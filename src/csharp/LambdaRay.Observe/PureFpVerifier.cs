using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Operations;

namespace LambdaRay.Observe;

internal static class PureFpVerifier
{
    internal sealed record Violation(string File, int Line, int Col, string Rule, string Message);

    private sealed class PolicyConfig
    {
        public bool NoComments { get; init; }
        public bool NoThrows { get; init; }
        public int? MaxFunctionLines { get; init; }
        public int? MaxBranches { get; init; }
        public int? MaxNesting { get; init; }
        public int? MaxFunctionsPerFile { get; init; }
        public List<string> PureNamespaces { get; init; } = new();
        public List<Regex> ExtraAllowedCallPatterns { get; init; } = new();
    }

    public static int RunCli(string[] args)
    {
        string? preludePath = null;
        string? policyPath = null;
        var files = new List<string>();

        for (var i = 0; i < args.Length; i++)
        {
            var a = args[i];
            if (a == "--prelude" && i + 1 < args.Length)
            {
                preludePath = args[++i];
            }
            else if (a == "--policy" && i + 1 < args.Length)
            {
                policyPath = args[++i];
            }
            else if (!a.StartsWith("-", StringComparison.Ordinal))
            {
                files.Add(Path.GetFullPath(a));
            }
        }

        if (files.Count == 0)
        {
            Console.Error.WriteLine("LambdaRay.Observe --pure-fp requires at least one .cs file.");
            return 2;
        }

        var policy = LoadPolicy(policyPath);
        var parseOptions = new CSharpParseOptions(LanguageVersion.Latest);

        var userTrees = new List<SyntaxTree>();
        var userTreePaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var f in files)
        {
            var text = File.ReadAllText(f, Encoding.UTF8);
            var tree = CSharpSyntaxTree.ParseText(text, parseOptions, path: f);
            userTrees.Add(tree);
            userTreePaths.Add(f);
        }

        var allTrees = new List<SyntaxTree>(userTrees);
        SyntaxTree? preludeTree = null;
        if (!string.IsNullOrEmpty(preludePath) && File.Exists(preludePath))
        {
            var fullPrelude = Path.GetFullPath(preludePath);
            if (!userTreePaths.Contains(fullPrelude))
            {
                var pText = File.ReadAllText(fullPrelude, Encoding.UTF8);
                preludeTree = CSharpSyntaxTree.ParseText(pText, parseOptions, path: fullPrelude);
                allTrees.Add(preludeTree);
            }
        }

        var refs = LoadTpaReferences();
        var hasTopLevel = userTrees.Any(t => t.GetRoot().ChildNodes().OfType<GlobalStatementSyntax>().Any());
        var outputKind = hasTopLevel ? OutputKind.ConsoleApplication : OutputKind.DynamicallyLinkedLibrary;

        var compilation = CSharpCompilation.Create(
            "LambdaRayPureFp",
            allTrees,
            refs,
            new CSharpCompilationOptions(
                outputKind,
                nullableContextOptions: NullableContextOptions.Enable,
                allowUnsafe: false));

        var checker = new Checker(compilation, userTrees, preludeTree, policy);
        var (violations, ilAudited) = checker.Verify();

        var jsonOptions = new JsonSerializerOptions
        {
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
            DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        };
        Console.WriteLine(JsonSerializer.Serialize(new { violations, ilAudited }, jsonOptions));
        return 0;
    }

    private static PolicyConfig LoadPolicy(string? policyPath)
    {
        if (string.IsNullOrEmpty(policyPath) || !File.Exists(policyPath))
        {
            return new PolicyConfig();
        }

        using var doc = JsonDocument.Parse(File.ReadAllText(policyPath, Encoding.UTF8));
        var root = doc.RootElement;

        bool GetBool(string name) =>
            root.TryGetProperty(name, out var el) && el.ValueKind == JsonValueKind.True;

        int? GetInt(string name) =>
            root.TryGetProperty(name, out var el) && el.ValueKind == JsonValueKind.Number && el.TryGetInt32(out var v)
                ? v
                : null;

        var pureNs = new List<string>();
        if (root.TryGetProperty("pureNamespaces", out var nsEl) && nsEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in nsEl.EnumerateArray())
            {
                if (item.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(item.GetString()))
                {
                    pureNs.Add(item.GetString()!);
                }
            }
        }

        var extraPatterns = new List<Regex>();
        if (root.TryGetProperty("extraAllowedCalls", out var extEl) && extEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in extEl.EnumerateArray())
            {
                if (item.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(item.GetString()))
                {
                    extraPatterns.Add(PureFpTaming.CompileAllowPattern(item.GetString()!));
                }
            }
        }

        return new PolicyConfig
        {
            NoComments = GetBool("noComments"),
            NoThrows = GetBool("noThrows"),
            MaxFunctionLines = GetInt("maxFunctionLines"),
            MaxBranches = GetInt("maxBranches"),
            MaxNesting = GetInt("maxNesting"),
            MaxFunctionsPerFile = GetInt("maxFunctionsPerFile"),
            PureNamespaces = pureNs,
            ExtraAllowedCallPatterns = extraPatterns,
        };
    }

    private static IEnumerable<MetadataReference> LoadTpaReferences()
    {
        return ((string?)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") ?? "")
            .Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries)
            .Where(p =>
            {
                var n = Path.GetFileName(p);
                return n.StartsWith("System.", StringComparison.Ordinal)
                    || n is "mscorlib.dll" or "netstandard.dll" or "Microsoft.CSharp.dll";
            })
            .Select(p => (MetadataReference)MetadataReference.CreateFromFile(p));
    }

    private sealed class Checker
    {
        private readonly CSharpCompilation _comp;
        private readonly List<SyntaxTree> _userTrees;
        private readonly SyntaxTree? _preludeTree;
        private readonly PolicyConfig _policy;
        private readonly bool _mixedMode;
        private readonly List<Violation> _violations = new();
        private readonly HashSet<string> _pureTypeClrNames = new(StringComparer.Ordinal);
        private readonly HashSet<(string TypeClrName, string MethodName)> _pureMethodKeys = new();
        private readonly Dictionary<(string TypeClrName, string MethodName), PureFpIlAuditor.SourceLoc> _methodLocs = new();
        private readonly Dictionary<SyntaxTree, SemanticModel> _models = new();

        public Checker(
            CSharpCompilation comp,
            List<SyntaxTree> userTrees,
            SyntaxTree? preludeTree,
            PolicyConfig policy)
        {
            _comp = comp;
            _userTrees = userTrees;
            _preludeTree = preludeTree;
            _policy = policy;
            foreach (var tree in userTrees)
            {
                _models[tree] = comp.GetSemanticModel(tree);
            }
            _mixedMode = DetectMixedMode();
        }

        private bool DetectMixedMode()
        {
            if (_policy.PureNamespaces.Count > 0) return true;
            if (HasPureDomainAttr(_comp.Assembly.GetAttributes())) return true;

            foreach (var tree in _userTrees)
            {
                var model = _models[tree];
                var root = tree.GetRoot();
                foreach (var decl in root.DescendantNodes())
                {
                    if (decl is BaseTypeDeclarationSyntax or BaseMethodDeclarationSyntax)
                    {
                        var sym = model.GetDeclaredSymbol(decl);
                        if (sym != null && HasPureDomainAttr(sym.GetAttributes()))
                        {
                            return true;
                        }
                    }
                }
            }
            return false;
        }

        private static bool HasPureDomainAttr(System.Collections.Immutable.ImmutableArray<AttributeData> attrs)
        {
            foreach (var a in attrs)
            {
                var name = a.AttributeClass?.Name;
                if (name is "PureDomainAttribute" or "PureDomain")
                {
                    return true;
                }
            }
            return false;
        }

        private bool IsNamespaceInPurePolicy(INamespaceSymbol? ns)
        {
            if (ns == null || _policy.PureNamespaces.Count == 0) return false;
            var full = ns.IsGlobalNamespace ? "" : ns.ToDisplayString();
            foreach (var prefix in _policy.PureNamespaces)
            {
                if (full == prefix || full.StartsWith(prefix + ".", StringComparison.Ordinal))
                {
                    return true;
                }
            }
            return false;
        }

        private bool IsInPureDomain(ISymbol? sym)
        {
            if (sym == null) return false;
            if (IsInPrelude(sym)) return false;
            if (!_mixedMode)
            {
                return SymbolEqualityComparer.Default.Equals(sym.ContainingAssembly, _comp.Assembly);
            }

            if (HasPureDomainAttr(_comp.Assembly.GetAttributes()))
            {
                return SymbolEqualityComparer.Default.Equals(sym.ContainingAssembly, _comp.Assembly);
            }

            if (IsNamespaceInPurePolicy(sym.ContainingNamespace))
            {
                return SymbolEqualityComparer.Default.Equals(sym.ContainingAssembly, _comp.Assembly);
            }

            for (var cur = sym; cur != null; cur = cur.ContainingSymbol)
            {
                if (cur is IAssemblySymbol) break;
                if (HasPureDomainAttr(cur.GetAttributes()))
                {
                    return true;
                }
            }
            return false;
        }

        private bool IsInPrelude(ISymbol? sym) =>
            sym != null && sym.ContainingNamespace?.ToDisplayString() == "LambdaRay.PureFp";

        private bool IsTreeFullyPure(SyntaxTree tree)
        {
            if (!_mixedMode) return true;
            if (HasPureDomainAttr(_comp.Assembly.GetAttributes())) return true;
            return false;
        }

        private static string FormatPath(SyntaxTree tree) => tree.FilePath.Replace('\\', '/');

        private void AddViolation(SyntaxNodeOrToken locNode, string rule, string message)
        {
            var loc = locNode.GetLocation();
            if (loc == null)
            {
                _violations.Add(new Violation(locNode.SyntaxTree?.FilePath.Replace('\\', '/') ?? "<unknown>", 1, 1, rule, message));
                return;
            }
            var lineSpan = loc.GetLineSpan();
            var file = (lineSpan.Path ?? locNode.SyntaxTree?.FilePath ?? "<unknown>").Replace('\\', '/');
            var line = lineSpan.StartLinePosition.Line + 1;
            var col = lineSpan.StartLinePosition.Character + 1;
            _violations.Add(new Violation(file, line, col, rule, message));
        }

        private void AddViolation(Location loc, string rule, string message)
        {
            var lineSpan = loc.GetLineSpan();
            var file = (lineSpan.Path ?? loc.SourceTree?.FilePath ?? "<unknown>").Replace('\\', '/');
            var line = lineSpan.StartLinePosition.Line + 1;
            var col = lineSpan.StartLinePosition.Character + 1;
            _violations.Add(new Violation(file, line, col, rule, message));
        }

        private static string GetClrTypeName(INamedTypeSymbol type)
        {
            var orig = type.OriginalDefinition;
            var chain = new Stack<string>();
            for (var cur = orig; cur != null; cur = cur.ContainingType)
            {
                chain.Push(cur.MetadataName);
            }
            var ns = orig.ContainingNamespace;
            var nsStr = ns == null || ns.IsGlobalNamespace ? "" : ns.ToDisplayString();
            var nested = string.Join("+", chain);
            return string.IsNullOrEmpty(nsStr) ? nested : $"{nsStr}.{nested}";
        }

        private static bool IsPureDomainType(Func<INamedTypeSymbol, bool> predicate, INamedTypeSymbol type) =>
            predicate(type);

        public (List<Violation> Violations, bool IlAudited) Verify()
        {
            CheckAssemblyAttributes();
            CollectPureDomainSymbols();
            CheckCompilerDiagnostics();

            foreach (var tree in _userTrees)
            {
                CheckTree(tree);
            }

            CheckCrossBoundaryCallSites();

            var ilAudited = false;
            var hasPureCompileError = _violations.Any(v => v.Rule == "compile-error");
            if (!hasPureCompileError)
            {
                ilAudited = PureFpIlAuditor.Audit(
                    _comp,
                    _pureTypeClrNames,
                    _pureMethodKeys,
                    auditWholePureTypes: !_mixedMode,
                    _methodLocs,
                    _policy.ExtraAllowedCallPatterns,
                    _violations);
                if (!ilAudited && _mixedMode)
                {
                    var errorTrees = new HashSet<SyntaxTree>(
                        _comp.GetDiagnostics()
                            .Where(d => d.Severity == DiagnosticSeverity.Error && d.Location.SourceTree != null)
                            .Select(d => d.Location.SourceTree!));
                    var pureOnlyTrees = _userTrees
                        .Where(t => !errorTrees.Contains(t) &&
                                    t.GetRoot().DescendantNodes().Any(n =>
                                        n is BaseTypeDeclarationSyntax or BaseMethodDeclarationSyntax &&
                                        IsInPureDomain(_models[t].GetDeclaredSymbol(n))))
                        .ToList();
                    if (_preludeTree != null) pureOnlyTrees.Add(_preludeTree);
                    if (pureOnlyTrees.Count > 0)
                    {
                        var fallbackComp = _comp.RemoveAllSyntaxTrees().AddSyntaxTrees(pureOnlyTrees);
                        ilAudited = PureFpIlAuditor.Audit(
                            fallbackComp,
                            _pureTypeClrNames,
                            _pureMethodKeys,
                            auditWholePureTypes: false,
                            _methodLocs,
                            _policy.ExtraAllowedCallPatterns,
                            _violations);
                    }
                }
            }

            var deduped = _violations
                .GroupBy(v => (v.File, v.Line, v.Col, v.Rule, v.Message))
                .Select(g => g.First())
                .ToList();

            return (deduped, ilAudited);
        }

        private void CollectPureDomainSymbols()
        {
            foreach (var tree in _userTrees)
            {
                var model = _models[tree];
                var root = tree.GetRoot();
                foreach (var td in root.DescendantNodes().OfType<BaseTypeDeclarationSyntax>())
                {
                    if (model.GetDeclaredSymbol(td) is INamedTypeSymbol ts && IsInPureDomain(ts))
                    {
                        var clrName = GetClrTypeName(ts);
                        _pureTypeClrNames.Add(clrName);
                        var span = td.GetLocation().GetLineSpan();
                        var loc = new PureFpIlAuditor.SourceLoc(
                            FormatPath(tree),
                            span.StartLinePosition.Line + 1,
                            span.StartLinePosition.Character + 1);
                        _methodLocs.TryAdd((clrName, ".ctor"), loc);
                        _methodLocs.TryAdd((clrName, ".cctor"), loc);
                    }
                }

                foreach (var node in root.DescendantNodes())
                {
                    if (node is BaseMethodDeclarationSyntax or AccessorDeclarationSyntax)
                    {
                        if (model.GetDeclaredSymbol(node) is IMethodSymbol ms &&
                            (IsInPureDomain(ms) || IsInPureDomain(ms.ContainingType)))
                        {
                            var clrType = GetClrTypeName(ms.ContainingType);
                            var mName = ms.MetadataName;
                            _pureMethodKeys.Add((clrType, mName));
                            var span = node.GetLocation().GetLineSpan();
                            _methodLocs.TryAdd(
                                (clrType, mName),
                                new PureFpIlAuditor.SourceLoc(
                                    FormatPath(tree),
                                    span.StartLinePosition.Line + 1,
                                    span.StartLinePosition.Character + 1));
                        }
                    }
                }
            }
        }

        private void CheckAssemblyAttributes()
        {
            foreach (var tree in _userTrees)
            {
                var root = tree.GetRoot();
                foreach (var attrList in root.DescendantNodes().OfType<AttributeListSyntax>())
                {
                    if (attrList.Target == null) continue;
                    var model = _models[tree];
                    var pureTree = IsTreeFullyPure(tree);
                    foreach (var attr in attrList.Attributes)
                    {
                        var attrSym = model.GetSymbolInfo(attr).Symbol?.ContainingType;
                        var attrName = attrSym?.ToDisplayString() ?? attr.Name.ToString();
                        if (pureTree || IsInPureDomain(attrSym))
                        {
                            if (attrName.EndsWith("SuppressMessageAttribute", StringComparison.Ordinal) ||
                                attrName.EndsWith("SuppressMessage", StringComparison.Ordinal))
                            {
                                AddViolation(attr, "no-suppress-message", "[SuppressMessage] is forbidden in pure domain");
                            }
                            else if (attrName.EndsWith("ModuleInitializerAttribute", StringComparison.Ordinal) ||
                                     attrName.EndsWith("ModuleInitializer", StringComparison.Ordinal))
                            {
                                AddViolation(attr, "no-module-init", "[ModuleInitializer] is forbidden in pure domain");
                            }
                        }
                    }
                }
            }
        }

        private void CheckCompilerDiagnostics()
        {
            foreach (var diag in _comp.GetDiagnostics())
            {
                var tree = diag.Location.SourceTree;
                if (tree == null || ReferenceEquals(tree, _preludeTree)) continue;

                var model = _models.GetValueOrDefault(tree);
                var inPure = IsTreeFullyPure(tree) || IsLocationInPureNode(tree, model, diag.Location);
                if (!inPure) continue;

                if (diag.Severity == DiagnosticSeverity.Error)
                {
                    AddViolation(diag.Location, "compile-error", $"{diag.Id}: {diag.GetMessage()}");
                }
                else if (diag.Id is "CS8509" or "CS8524")
                {
                    if (!IsExhaustiveAdtOrEnumSwitch(tree, model, diag.Location))
                    {
                        AddViolation(diag.Location, "non-exhaustive-switch", $"{diag.Id}: switch expression does not handle all possible inputs");
                    }
                }
            }
        }

        private bool IsLocationInPureNode(SyntaxTree tree, SemanticModel? model, Location loc)
        {
            if (model == null || !loc.IsInSource) return false;
            var node = tree.GetRoot().FindNode(loc.SourceSpan);
            for (var cur = node; cur != null; cur = cur.Parent)
            {
                if (cur is BaseMethodDeclarationSyntax or AccessorDeclarationSyntax or BaseTypeDeclarationSyntax)
                {
                    var sym = model.GetDeclaredSymbol(cur);
                    if (IsInPureDomain(sym)) return true;
                }
            }
            return false;
        }

        private bool IsExhaustiveAdtOrEnumSwitch(SyntaxTree tree, SemanticModel? model, Location loc)
        {
            if (model == null || !loc.IsInSource) return false;
            var node = tree.GetRoot().FindNode(loc.SourceSpan);
            var switchExpr = node.FirstAncestorOrSelf<SwitchExpressionSyntax>();
            if (switchExpr == null) return false;

            var govType = model.GetTypeInfo(switchExpr.GoverningExpression).Type;
            if (govType == null) return false;

            foreach (var arm in switchExpr.Arms)
            {
                if (arm.WhenClause == null && arm.Pattern is DiscardPatternSyntax or VarPatternSyntax)
                {
                    return true;
                }
            }

            var sameSym = SymbolEqualityComparer.Default;
            if (govType.TypeKind == TypeKind.Enum)
            {
                var allMembers = govType.GetMembers()
                    .OfType<IFieldSymbol>()
                    .Where(f => f.HasConstantValue)
                    .ToList();
                if (allMembers.Count == 0) return false;

                var covered = new HashSet<object>();
                foreach (var arm in switchExpr.Arms)
                {
                    if (arm.WhenClause != null) continue;
                    CollectCoveredConstants(arm.Pattern, model, covered);
                }
                return allMembers.All(m => m.ConstantValue != null && covered.Contains(m.ConstantValue));
            }

            if (govType is INamedTypeSymbol named && named.IsAbstract && named.IsRecord &&
                (IsInPureDomain(named.OriginalDefinition) || IsInPrelude(named.OriginalDefinition)))
            {
                var subtypes = new List<INamedTypeSymbol>();
                CollectClosedSubtypes(named.OriginalDefinition, subtypes);
                if (subtypes.Count == 0) return false;

                var coveredTypes = new HashSet<INamedTypeSymbol>(sameSym);
                foreach (var arm in switchExpr.Arms)
                {
                    if (arm.WhenClause != null) continue;
                    CollectCoveredTypes(arm.Pattern, model, coveredTypes);
                }
                return subtypes.All(st => coveredTypes.Contains(st));
            }

            return false;
        }

        private void CollectClosedSubtypes(INamedTypeSymbol baseOrig, List<INamedTypeSymbol> output)
        {
            var sameSym = SymbolEqualityComparer.Default;
            foreach (var tree in _comp.SyntaxTrees)
            {
                var sm = _comp.GetSemanticModel(tree);
                foreach (var rd in tree.GetRoot().DescendantNodes().OfType<RecordDeclarationSyntax>())
                {
                    if (sm.GetDeclaredSymbol(rd) is INamedTypeSymbol ts &&
                        !ts.IsAbstract &&
                        ts.BaseType != null &&
                        sameSym.Equals(ts.BaseType.OriginalDefinition, baseOrig))
                    {
                        output.Add(ts.OriginalDefinition);
                    }
                }
            }
        }

        private static void CollectCoveredConstants(PatternSyntax pattern, SemanticModel model, HashSet<object> covered)
        {
            switch (pattern)
            {
                case ConstantPatternSyntax cp:
                    var cv = model.GetConstantValue(cp.Expression);
                    if (cv.HasValue && cv.Value != null) covered.Add(cv.Value);
                    break;
                case BinaryPatternSyntax bp when bp.IsKind(SyntaxKind.OrPattern):
                    CollectCoveredConstants(bp.Left, model, covered);
                    CollectCoveredConstants(bp.Right, model, covered);
                    break;
                case ParenthesizedPatternSyntax pp:
                    CollectCoveredConstants(pp.Pattern, model, covered);
                    break;
            }
        }

        private static void CollectCoveredTypes(PatternSyntax pattern, SemanticModel model, HashSet<INamedTypeSymbol> covered)
        {
            switch (pattern)
            {
                case ConstantPatternSyntax cp:
                    if ((model.GetSymbolInfo(cp.Expression).Symbol ?? model.GetTypeInfo(cp.Expression).Type) is INamedTypeSymbol cpType)
                        covered.Add(cpType.OriginalDefinition);
                    break;
                case DeclarationPatternSyntax dp:
                    if (model.GetTypeInfo(dp.Type).Type is INamedTypeSymbol nt) covered.Add(nt.OriginalDefinition);
                    break;
                case TypePatternSyntax tp:
                    if (model.GetTypeInfo(tp.Type).Type is INamedTypeSymbol nt2) covered.Add(nt2.OriginalDefinition);
                    break;
                case RecursivePatternSyntax rp when rp.Type != null:
                    if (model.GetTypeInfo(rp.Type).Type is INamedTypeSymbol nt3) covered.Add(nt3.OriginalDefinition);
                    break;
                case BinaryPatternSyntax bp when bp.IsKind(SyntaxKind.OrPattern):
                    CollectCoveredTypes(bp.Left, model, covered);
                    CollectCoveredTypes(bp.Right, model, covered);
                    break;
                case ParenthesizedPatternSyntax pp:
                    CollectCoveredTypes(pp.Pattern, model, covered);
                    break;
            }
        }

        private void CheckTree(SyntaxTree tree)
        {
            var root = tree.GetRoot();
            var model = _models[tree];
            var filePure = IsTreeFullyPure(tree);

            if (filePure)
            {
                CheckTreeTrivia(tree, root);
            }

            if (filePure)
            {
                var topFuncs = root.DescendantNodes()
                    .Count(n => n is MethodDeclarationSyntax or ConstructorDeclarationSyntax);
                if (_policy.MaxFunctionsPerFile is int maxF && topFuncs > maxF)
                {
                    AddViolation(root, "max-functions-per-file", $"{topFuncs} functions exceeds limit of {maxF}");
                }

                foreach (var globalStmt in root.ChildNodes().OfType<GlobalStatementSyntax>())
                {
                    CheckPureSyntaxTreeSubtree(globalStmt, model, isPureOwner: true, ownerKind: OwnerKind.Method, allowTopReturnVoid: false);
                    var op = model.GetOperation(globalStmt.Statement);
                    if (op != null)
                    {
                        CheckPureOperationTree(op, model, owningMethod: null, owningType: null, overrideRule: null);
                    }
                }
            }

            foreach (var td in root.DescendantNodes().OfType<BaseTypeDeclarationSyntax>())
            {
                var typeSym = model.GetDeclaredSymbol(td) as INamedTypeSymbol;
                if (typeSym == null) continue;
                var typePure = filePure || IsInPureDomain(typeSym);
                if (typePure)
                {
                    if (!filePure) CheckSubtreeTrivia(td);
                    CheckPureTypeDeclaration(td, typeSym, model);
                }
            }

            foreach (var del in root.DescendantNodes().OfType<DelegateDeclarationSyntax>())
            {
                var sym = model.GetDeclaredSymbol(del);
                if (filePure || IsInPureDomain(sym))
                {
                    AddViolation(del, "no-delegates", $"delegate declaration '{del.Identifier.Text}' is forbidden; use System.Func<...>");
                }
            }

            foreach (var evt in root.DescendantNodes().OfType<EventDeclarationSyntax>())
            {
                if (filePure || IsInPureDomain(model.GetDeclaredSymbol(evt)))
                {
                    AddViolation(evt, "no-events", $"event '{evt.Identifier.Text}' is forbidden in pure domain");
                }
            }
            foreach (var evf in root.DescendantNodes().OfType<EventFieldDeclarationSyntax>())
            {
                if (filePure || IsInPureDomain(model.GetDeclaredSymbol(evf.Declaration.Variables.First())))
                {
                    AddViolation(evf, "no-events", "event field is forbidden in pure domain");
                }
            }

            foreach (var fieldDecl in root.DescendantNodes().OfType<FieldDeclarationSyntax>())
            {
                var firstVar = fieldDecl.Declaration.Variables.FirstOrDefault();
                var fSym = firstVar != null ? model.GetDeclaredSymbol(firstVar) as IFieldSymbol : null;
                if (fSym == null) continue;
                var memberPure = filePure || IsInPureDomain(fSym);
                if (memberPure)
                {
                    CheckPureFieldDeclaration(fieldDecl, fSym, model);
                }
            }

            foreach (var propDecl in root.DescendantNodes().OfType<PropertyDeclarationSyntax>())
            {
                var pSym = model.GetDeclaredSymbol(propDecl) as IPropertySymbol;
                if (pSym == null) continue;
                if (filePure || IsInPureDomain(pSym))
                {
                    CheckPurePropertyDeclaration(propDecl, pSym, model);
                }
            }

            foreach (var member in root.DescendantNodes().OfType<MemberDeclarationSyntax>())
            {
                if (member is BaseMethodDeclarationSyntax bm)
                {
                    var mSym = model.GetDeclaredSymbol(bm) as IMethodSymbol;
                    if (mSym == null) continue;
                    var methodPure = filePure || IsInPureDomain(mSym);
                    if (!methodPure) continue;

                    if (!filePure)
                    {
                        CheckSubtreeTrivia(bm);
                    }

                    CheckPureMethod(bm, mSym, model);
                }
                else if (member is DestructorDeclarationSyntax dtor)
                {
                    var dSym = model.GetDeclaredSymbol(dtor);
                    if (filePure || IsInPureDomain(dSym))
                    {
                        AddViolation(dtor, "no-finalizer", "finalizer (~Destructor) is forbidden in pure domain");
                    }
                }
            }
        }

        private void CheckTreeTrivia(SyntaxTree tree, SyntaxNode root)
        {
            foreach (var trivia in root.DescendantTrivia(descendIntoTrivia: true))
            {
                CheckSingleTrivia(trivia);
            }
        }

        private void CheckSubtreeTrivia(SyntaxNode node)
        {
            foreach (var trivia in node.DescendantTrivia(descendIntoTrivia: true))
            {
                CheckSingleTrivia(trivia);
            }
        }

        private void CheckSingleTrivia(SyntaxTrivia trivia)
        {
            if (_policy.NoComments && trivia.Kind() is SyntaxKind.SingleLineCommentTrivia
                    or SyntaxKind.MultiLineCommentTrivia
                    or SyntaxKind.SingleLineDocumentationCommentTrivia
                    or SyntaxKind.MultiLineDocumentationCommentTrivia)
            {
                AddViolation(trivia.GetLocation(), "no-comments", "comments are forbidden by policy");
            }
            else if (trivia.IsKind(SyntaxKind.PragmaWarningDirectiveTrivia))
            {
                if (trivia.GetStructure() is PragmaWarningDirectiveTriviaSyntax pw &&
                    pw.DisableOrRestoreKeyword.IsKind(SyntaxKind.DisableKeyword))
                {
                    AddViolation(trivia.GetLocation(), "no-pragma-suppress", "#pragma warning disable is forbidden in pure domain");
                }
            }
        }

        private void CheckPureTypeDeclaration(BaseTypeDeclarationSyntax td, INamedTypeSymbol typeSym, SemanticModel model)
        {
            CheckPureAttributesOnSyntax(td, model);

            if (td is InterfaceDeclarationSyntax)
            {
                AddViolation(td, "no-interfaces", $"interface '{typeSym.Name}' is forbidden in pure domain");
                return;
            }

            if (td is StructDeclarationSyntax ||
                (td is RecordDeclarationSyntax rdStruct && rdStruct.ClassOrStructKeyword.IsKind(SyntaxKind.StructKeyword)))
            {
                if (!typeSym.IsReadOnly)
                {
                    AddViolation(td, "mutable-struct", $"struct '{typeSym.Name}' must be declared 'readonly'");
                }
            }
            else if (td is ClassDeclarationSyntax)
            {
                if (!typeSym.IsStatic)
                {
                    AddViolation(td, "no-classes", $"non-record class '{typeSym.Name}' is forbidden in pure domain; use 'sealed record', 'abstract record', 'readonly record struct', or 'static class'");
                }
            }
            else if (td is RecordDeclarationSyntax rd)
            {
                if (!typeSym.IsSealed && !typeSym.IsAbstract)
                {
                    AddViolation(rd, "open-inheritance", $"record '{typeSym.Name}' must be 'sealed' or closed 'abstract record'");
                }

                if (typeSym.IsAbstract)
                {
                    var explicitCtors = typeSym.InstanceConstructors.Where(c => !c.IsImplicitlyDeclared).ToList();
                    var hasPublicOrProtectedImplicit = explicitCtors.Count == 0;
                    var hasNonPrivate = explicitCtors.Any(c => c.DeclaredAccessibility != Accessibility.Private);
                    if (hasPublicOrProtectedImplicit || hasNonPrivate)
                    {
                        AddViolation(rd, "open-sum-type", $"abstract record '{typeSym.Name}' must declare a private constructor (and no non-private constructors) to form a closed Sum Type");
                    }
                }

                if (typeSym.BaseType != null && typeSym.BaseType.SpecialType != SpecialType.System_Object)
                {
                    if (!IsInPureDomain(typeSym.BaseType) && !IsInPrelude(typeSym.BaseType))
                    {
                        AddViolation(rd, "open-inheritance", $"record '{typeSym.Name}' cannot inherit external type '{typeSym.BaseType.ToDisplayString()}'");
                    }
                    else if (!typeSym.BaseType.IsAbstract || !typeSym.BaseType.IsRecord)
                    {
                        AddViolation(rd, "open-inheritance", $"record '{typeSym.Name}' may only inherit a closed abstract record");
                    }
                }

                var nonRecordInterfaces = typeSym.Interfaces
                    .Where(i => !(i.OriginalDefinition.ToDisplayString() == "System.IEquatable<T>"))
                    .ToList();
                if (nonRecordInterfaces.Count > 0)
                {
                    AddViolation(rd, "open-inheritance", $"record '{typeSym.Name}' cannot implement interfaces in pure domain");
                }
            }

            if (td is RecordDeclarationSyntax recDecl && recDecl.ParameterList != null)
            {
                foreach (var param in recDecl.ParameterList.Parameters)
                {
                    if (model.GetDeclaredSymbol(param) is IParameterSymbol ps)
                    {
                        ValidateSymbolType(param, ps.Type);
                    }
                }
            }
        }

        private void CheckPureAttributesOnSyntax(SyntaxNode node, SemanticModel model)
        {
            foreach (var attrList in node.ChildNodes().OfType<AttributeListSyntax>())
            {
                foreach (var attr in attrList.Attributes)
                {
                    var sym = model.GetSymbolInfo(attr).Symbol?.ContainingType;
                    var name = sym?.ToDisplayString() ?? attr.Name.ToString();
                    if (name.EndsWith("SuppressMessageAttribute", StringComparison.Ordinal) ||
                        name.EndsWith("SuppressMessage", StringComparison.Ordinal))
                    {
                        AddViolation(attr, "no-suppress-message", "[SuppressMessage] is forbidden in pure domain");
                    }
                    else if (name.EndsWith("ModuleInitializerAttribute", StringComparison.Ordinal) ||
                             name.EndsWith("ModuleInitializer", StringComparison.Ordinal))
                    {
                        AddViolation(attr, "no-module-init", "[ModuleInitializer] is forbidden in pure domain");
                    }
                    else if (name.EndsWith("StructLayoutAttribute", StringComparison.Ordinal) ||
                             name.EndsWith("StructLayout", StringComparison.Ordinal))
                    {
                        var text = attr.ArgumentList?.ToString() ?? "";
                        if (text.Contains("Explicit", StringComparison.Ordinal))
                        {
                            AddViolation(attr, "no-explicit-layout", "[StructLayout(LayoutKind.Explicit)] is forbidden in pure domain");
                        }
                    }
                }
            }
        }

        private void CheckPureFieldDeclaration(FieldDeclarationSyntax fd, IFieldSymbol fSym, SemanticModel model)
        {
            CheckPureAttributesOnSyntax(fd, model);
            foreach (var v in fd.Declaration.Variables)
            {
                if (model.GetDeclaredSymbol(v) is not IFieldSymbol sym) continue;

                if (sym.IsStatic)
                {
                    if (!sym.IsReadOnly && !sym.IsConst)
                    {
                        AddViolation(v, "no-mutable-static", $"mutable static field '{sym.Name}' is forbidden in pure domain");
                    }
                }
                else if (!sym.IsReadOnly && !sym.IsConst)
                {
                    AddViolation(v, "no-mutable-member", $"mutable instance field '{sym.Name}' must be readonly");
                }

                ValidateSymbolType(fd.Declaration.Type, sym.Type);

                if (v.Initializer != null)
                {
                    CheckPureSyntaxTreeSubtree(v.Initializer.Value, model, true, OwnerKind.FieldInit, false);
                    var op = model.GetOperation(v.Initializer);
                    if (op != null)
                    {
                        CheckPureOperationTree(op, model, null, sym.ContainingType, null);
                    }
                }
            }
        }

        private void CheckPurePropertyDeclaration(PropertyDeclarationSyntax pd, IPropertySymbol pSym, SemanticModel model)
        {
            CheckPureAttributesOnSyntax(pd, model);

            if (pSym.IsStatic)
            {
                if (pSym.SetMethod != null)
                {
                    AddViolation(pd, "no-mutable-static", $"mutable static property '{pSym.Name}' is forbidden in pure domain");
                }
            }
            else if (pSym.SetMethod != null && !pSym.SetMethod.IsInitOnly)
            {
                AddViolation(pd, "no-mutable-member", $"property '{pSym.Name}' must be get-only or init-only");
            }

            if (pSym.IsVirtual || pSym.IsAbstract || pSym.IsOverride)
            {
                AddViolation(pd, "no-polymorphism", $"property '{pSym.Name}' cannot use virtual/abstract/override dispatch");
            }

            ValidateSymbolType(pd.Type, pSym.Type);

            if (pd.ExpressionBody != null)
            {
                CheckPureSyntaxTreeSubtree(pd.ExpressionBody, model, true, OwnerKind.Method, false);
                var op = model.GetOperation(pd.ExpressionBody);
                if (op != null) CheckPureOperationTree(op, model, pSym.GetMethod, pSym.ContainingType, null);
            }

            if (pd.Initializer != null)
            {
                CheckPureSyntaxTreeSubtree(pd.Initializer.Value, model, true, OwnerKind.FieldInit, false);
                var op = model.GetOperation(pd.Initializer);
                if (op != null) CheckPureOperationTree(op, model, null, pSym.ContainingType, null);
            }

            if (pd.AccessorList != null)
            {
                foreach (var acc in pd.AccessorList.Accessors)
                {
                    var body = (SyntaxNode?)acc.Body ?? acc.ExpressionBody;
                    if (body == null) continue;
                    var isInit = acc.Keyword.IsKind(SyntaxKind.InitKeyword);
                    CheckPureSyntaxTreeSubtree(body, model, true, isInit ? OwnerKind.Constructor : OwnerKind.Method, allowTopReturnVoid: isInit);
                    var accSym = model.GetDeclaredSymbol(acc);
                    var op = model.GetOperation(acc);
                    if (op != null) CheckPureOperationTree(op, model, accSym, pSym.ContainingType, null);
                }
            }
        }

        private void CheckPureMethod(BaseMethodDeclarationSyntax bm, IMethodSymbol mSym, SemanticModel model)
        {
            CheckPureAttributesOnSyntax(bm, model);

            if (mSym.MethodKind == MethodKind.StaticConstructor)
            {
                AddViolation(bm, "no-static-ctor", "static constructors are forbidden in pure domain");
                return;
            }

            if (mSym.IsVirtual || mSym.IsAbstract || mSym.IsOverride)
            {
                AddViolation(bm, "no-polymorphism", $"method '{mSym.Name}' cannot use virtual/abstract/override");
            }

            if (!mSym.IsStatic && !IsInPureDomain(mSym.ContainingType))
            {
                AddViolation(bm, "disallowed-type", $"[PureDomain] instance method '{mSym.Name}' cannot belong to impure type '{mSym.ContainingType.Name}'; make it static or mark the type as a pure record/readonly struct");
            }
            else if (!mSym.IsStatic)
            {
                ValidateSymbolType(bm, mSym.ContainingType);
            }

            if (bm is MethodDeclarationSyntax md)
            {
                if (md.Modifiers.Any(m => m.IsKind(SyntaxKind.AsyncKeyword)))
                {
                    AddViolation(md, "no-suspends", $"async method '{mSym.Name}' is forbidden in pure domain");
                }
                if (md.Modifiers.Any(m => m.IsKind(SyntaxKind.UnsafeKeyword)))
                {
                    AddViolation(md, "no-unsafe", $"unsafe method '{mSym.Name}' is forbidden in pure domain");
                }
                if (mSym.ReturnsVoid)
                {
                    AddViolation(md.ReturnType, "no-void", $"void return on '{mSym.Name}' is forbidden in expression-oriented pure domain");
                }
                else
                {
                    ValidateSymbolType(md.ReturnType, mSym.ReturnType);
                }
            }

            foreach (var p in bm.ParameterList.Parameters)
            {
                if (model.GetDeclaredSymbol(p) is not IParameterSymbol pSym) continue;
                if (pSym.RefKind is RefKind.Ref or RefKind.Out)
                {
                    AddViolation(p, "no-ref-mutation", $"{pSym.RefKind.ToString().ToLowerInvariant()} parameter '{pSym.Name}' is forbidden in pure domain");
                }
                else
                {
                    ValidateSymbolType(p, pSym.Type);
                }
            }

            var body = (SyntaxNode?)bm.Body ?? bm.ExpressionBody;
            if (body == null) return;

            var isCtor = mSym.MethodKind == MethodKind.Constructor;
            CheckPureSyntaxTreeSubtree(body, model, true, isCtor ? OwnerKind.Constructor : OwnerKind.Method, allowTopReturnVoid: isCtor);

            var op = model.GetOperation(body);
            if (op != null)
            {
                CheckPureOperationTree(op, model, mSym, mSym.ContainingType, null);
            }

            CheckComplexityMetrics(bm, body, mSym.Name);
        }

        private void ValidateSymbolType(SyntaxNode node, ITypeSymbol type)
        {
            var visiting = new HashSet<ITypeSymbol>(SymbolEqualityComparer.Default);
            if (!PureFpTaming.ValidatePureType(type, IsInPureDomain, visiting, out var reason))
            {
                AddViolation(node, "disallowed-type", reason);
            }
        }

        private void CheckComplexityMetrics(SyntaxNode decl, SyntaxNode body, string name)
        {
            var span = decl.GetLocation().GetLineSpan();
            var lines = span.EndLinePosition.Line - span.StartLinePosition.Line + 1;
            var branches = 0;
            var maxNesting = 0;

            void Walk(SyntaxNode n, int depth)
            {
                if (n is LocalFunctionStatementSyntax or AnonymousFunctionExpressionSyntax) return;
                var nextDepth = depth;
                var isElseIf = n is IfStatementSyntax ifs && ifs.Parent is ElseClauseSyntax;
                if (n is IfStatementSyntax or SwitchStatementSyntax or TryStatementSyntax)
                {
                    if (!isElseIf)
                    {
                        nextDepth = depth + 1;
                        if (nextDepth > maxNesting) maxNesting = nextDepth;
                    }
                }
                if (n is IfStatementSyntax or SwitchSectionSyntax or SwitchExpressionArmSyntax or ConditionalExpressionSyntax)
                {
                    branches++;
                }
                foreach (var c in n.ChildNodes()) Walk(c, nextDepth);
            }

            Walk(body, 0);

            if (_policy.MaxFunctionLines is int maxL && lines > maxL)
            {
                AddViolation(decl, "max-function-lines", $"function '{name}' has {lines} lines (limit {maxL})");
            }
            if (_policy.MaxBranches is int maxB && branches > maxB)
            {
                AddViolation(decl, "max-branches", $"function '{name}' has {branches} branches (limit {maxB})");
            }
            if (_policy.MaxNesting is int maxN && maxNesting > maxN)
            {
                AddViolation(decl, "max-nesting", $"function '{name}' has nesting depth {maxNesting} (limit {maxN})");
            }
        }

        private enum OwnerKind
        {
            Method,
            Constructor,
            FieldInit,
        }

        private void CheckPureSyntaxTreeSubtree(
            SyntaxNode rootNode,
            SemanticModel model,
            bool isPureOwner,
            OwnerKind ownerKind,
            bool allowTopReturnVoid,
            string? overrideRule = null)
        {
            string R(string natural) => overrideRule ?? natural;

            foreach (var node in rootNode.DescendantNodesAndSelf())
            {
                switch (node)
                {
                    case ForStatementSyntax or ForEachStatementSyntax or ForEachVariableStatementSyntax or WhileStatementSyntax or DoStatementSyntax:
                        AddViolation(node, R("no-loops"), "imperative loops are forbidden in pure domain; use Pure.Loop or Pure.Unfold");
                        break;

                    case GotoStatementSyntax or LabeledStatementSyntax:
                        AddViolation(node, R("no-goto"), "goto and labels are forbidden in pure domain");
                        break;

                    case LockStatementSyntax:
                        AddViolation(node, R("no-lock"), "lock statement is forbidden in pure domain");
                        break;

                    case UsingStatementSyntax:
                        AddViolation(node, R("no-using-disposable"), "using statement is forbidden in pure domain");
                        break;

                    case LocalDeclarationStatementSyntax lds when lds.UsingKeyword.IsKind(SyntaxKind.UsingKeyword):
                        AddViolation(node, R("no-using-disposable"), "using declaration is forbidden in pure domain");
                        break;

                    case TryStatementSyntax or CatchClauseSyntax:
                        AddViolation(node, R("no-catch"), "try/catch/finally is forbidden in pure domain");
                        break;

                    case UnsafeStatementSyntax or FixedStatementSyntax or StackAllocArrayCreationExpressionSyntax or ImplicitStackAllocArrayCreationExpressionSyntax or PointerTypeSyntax:
                        AddViolation(node, R("no-unsafe"), $"unsafe construct '{node.Kind()}' is forbidden in pure domain");
                        break;

                    case AwaitExpressionSyntax or YieldStatementSyntax:
                        AddViolation(node, R("no-suspends"), $"coroutine/async '{node.Kind()}' is forbidden in pure domain");
                        break;

                    case ThrowStatementSyntax or ThrowExpressionSyntax when _policy.NoThrows:
                        AddViolation(node, R("no-throws"), "throw is forbidden by policy");
                        break;

                    case ArrayCreationExpressionSyntax or ImplicitArrayCreationExpressionSyntax:
                        AddViolation(node, R("disallowed-type"), "array allocation is forbidden; use ImmutableArray<T>");
                        break;

                    case ExpressionStatementSyntax es:
                        if (!(es.Expression is AssignmentExpressionSyntax && ownerKind == OwnerKind.Constructor) &&
                            !(es.Expression is ThrowExpressionSyntax))
                        {
                            AddViolation(es, R("no-discarded-expression"), "bare expression statement is forbidden; pure functions must bind or return values");
                        }
                        break;

                    case LocalFunctionStatementSyntax lf:
                    {
                        var lSym = model.GetDeclaredSymbol(lf) as IMethodSymbol;
                        if (lf.Modifiers.Any(m => m.IsKind(SyntaxKind.AsyncKeyword)))
                        {
                            AddViolation(lf, R("no-suspends"), $"async local function '{lf.Identifier.Text}' is forbidden");
                        }
                        if (lSym != null && lSym.ReturnsVoid)
                        {
                            AddViolation(lf.ReturnType, R("no-void"), $"void local function '{lf.Identifier.Text}' is forbidden");
                        }
                        else if (lSym != null)
                        {
                            var visiting = new HashSet<ITypeSymbol>(SymbolEqualityComparer.Default);
                            if (!PureFpTaming.ValidatePureType(lSym.ReturnType, IsInPureDomain, visiting, out var reason))
                            {
                                AddViolation(lf.ReturnType, R("disallowed-type"), reason);
                            }
                        }
                        foreach (var p in lf.ParameterList.Parameters)
                        {
                            var pSym = model.GetDeclaredSymbol(p) as IParameterSymbol;
                            if (pSym != null && pSym.RefKind is RefKind.Ref or RefKind.Out)
                            {
                                AddViolation(p, R("no-ref-mutation"), $"{pSym.RefKind} parameter is forbidden");
                            }
                        }
                        break;
                    }

                    case AnonymousFunctionExpressionSyntax af:
                    {
                        if (af.AsyncKeyword.IsKind(SyntaxKind.AsyncKeyword))
                        {
                            AddViolation(af, R("no-suspends"), "async lambda is forbidden in pure domain");
                        }
                        if (model.GetTypeInfo(af).ConvertedType is INamedTypeSymbol delType &&
                            delType.DelegateInvokeMethod is { ReturnsVoid: true })
                        {
                            AddViolation(af, R("no-void"), "void/Action lambda is forbidden; lambdas must return a value");
                        }
                        break;
                    }

                    case VariableDeclaratorSyntax vd:
                    {
                        if (model.GetDeclaredSymbol(vd) is ILocalSymbol locSym)
                        {
                            if (locSym.IsRef)
                            {
                                AddViolation(vd, R("no-ref-mutation"), "ref local is forbidden");
                            }
                            else
                            {
                                var visiting = new HashSet<ITypeSymbol>(SymbolEqualityComparer.Default);
                                if (!PureFpTaming.ValidatePureType(locSym.Type, IsInPureDomain, visiting, out var reason))
                                {
                                    AddViolation(vd, R("disallowed-type"), reason);
                                }
                            }
                        }
                        break;
                    }

                    case ArgumentSyntax arg when arg.RefKindKeyword.Kind() is SyntaxKind.RefKeyword or SyntaxKind.OutKeyword:
                        AddViolation(arg, R("no-ref-mutation"), $"{arg.RefKindKeyword.Text} argument is forbidden in pure domain");
                        break;

                    case IdentifierNameSyntax id when id.Identifier.Text == "dynamic" &&
                                                     model.GetSymbolInfo(id).Symbol == null &&
                                                     model.GetTypeInfo(id).Type?.TypeKind == TypeKind.Dynamic:
                        AddViolation(id, R("no-dynamic"), "dynamic type is forbidden in pure domain");
                        break;
                }
            }
        }

        private void CheckPureOperationTree(
            IOperation rootOp,
            SemanticModel model,
            IMethodSymbol? owningMethod,
            INamedTypeSymbol? owningType,
            string? overrideRule)
        {
            string R(string natural) => overrideRule ?? natural;
            var sameSym = SymbolEqualityComparer.Default;

            void Walk(IOperation op, IMethodSymbol? currentCallable)
            {
                if (op is IAnonymousFunctionOperation afOp)
                {
                    CheckAnonymousLambdaCaptures(afOp, model, currentCallable, inShellBoundary: false, overrideRule);
                    foreach (var child in op.ChildOperations)
                    {
                        Walk(child, afOp.Symbol);
                    }
                    return;
                }
                if (op is ILocalFunctionOperation lfOp)
                {
                    foreach (var child in op.ChildOperations)
                    {
                        Walk(child, lfOp.Symbol);
                    }
                    return;
                }

                switch (op)
                {
                    case IInvalidOperation:
                        AddViolation(op.Syntax, R("compile-error"), "invalid expression in pure domain");
                        return;

                    case IDynamicInvocationOperation or IDynamicMemberReferenceOperation or IDynamicIndexerAccessOperation or IDynamicObjectCreationOperation:
                        AddViolation(op.Syntax, R("no-dynamic"), "dynamic operation is forbidden in pure domain");
                        return;

                    case IEventAssignmentOperation or IRaiseEventOperation:
                        AddViolation(op.Syntax, R("no-events"), "event subscription/invocation is forbidden in pure domain");
                        return;

                    case ILockOperation:
                        AddViolation(op.Syntax, R("no-lock"), "lock is forbidden in pure domain");
                        return;

                    case IUsingOperation or IUsingDeclarationOperation:
                        AddViolation(op.Syntax, R("no-using-disposable"), "using disposable is forbidden in pure domain");
                        return;

                    case ILoopOperation:
                        AddViolation(op.Syntax, R("no-loops"), "loop is forbidden in pure domain");
                        return;

                    case IAwaitOperation:
                        AddViolation(op.Syntax, R("no-suspends"), "await is forbidden in pure domain");
                        return;

                    case ITypeParameterObjectCreationOperation:
                        AddViolation(op.Syntax, R("disallowed-operation"), "generic new T() uses runtime Activator reflection");
                        break;

                    case IAddressOfOperation:
                        AddViolation(op.Syntax, R("no-unsafe"), "address-of (&) is forbidden in pure domain");
                        break;

                    case ISizeOfOperation:
                        AddViolation(op.Syntax, R("disallowed-operation"), "sizeof is forbidden in pure domain");
                        break;

                    case IArrayCreationOperation:
                        AddViolation(op.Syntax, R("disallowed-type"), "array allocation (including implicit params array) is forbidden; use ImmutableArray<T>");
                        break;

                    case ISimpleAssignmentOperation sa:
                    {
                        if (IsAllowedInitializerAssignment(sa, currentCallable, owningType))
                        {
                            Walk(sa.Value, currentCallable);
                            return;
                        }
                        AddViolation(sa.Syntax, R("no-mutation"), $"assignment/reassignment '{sa.Syntax}' is forbidden in pure domain");
                        break;
                    }

                    case ICompoundAssignmentOperation or ICoalesceAssignmentOperation or IIncrementOrDecrementOperation:
                        AddViolation(op.Syntax, R("no-mutation"), $"mutation '{op.Syntax}' is forbidden in pure domain");
                        break;

                    case IDeconstructionAssignmentOperation da:
                    {
                        if (!IsFreshDeconstructionTarget(da.Target))
                        {
                            AddViolation(da.Syntax, R("no-mutation"), $"deconstruction reassignment '{da.Syntax}' is forbidden");
                        }
                        break;
                    }

                    case IInvocationOperation inv:
                    {
                        ValidateTargetSymbol(inv.Syntax, inv.TargetMethod, R("disallowed-call"), isInvocation: true);
                        ValidateTypeArguments(inv.Syntax, inv.TargetMethod.TypeArguments, R("disallowed-type"));
                        if (inv.Instance != null && inv.TargetMethod.ContainingType.TypeKind != TypeKind.Delegate)
                        {
                            ValidateReceiverType(inv.Syntax, inv.Instance.Type, R("disallowed-type"));
                        }
                        break;
                    }

                    case IMethodReferenceOperation mr:
                    {
                        ValidateTargetSymbol(mr.Syntax, mr.Method, R("disallowed-call"), isInvocation: true);
                        ValidateTypeArguments(mr.Syntax, mr.Method.TypeArguments, R("disallowed-type"));
                        if (mr.Instance != null)
                        {
                            ValidateReceiverType(mr.Syntax, mr.Instance.Type, R("disallowed-type"));
                        }
                        break;
                    }

                    case IObjectCreationOperation oc:
                    {
                        if (oc.Constructor != null)
                        {
                            ValidateTargetSymbol(oc.Syntax, oc.Constructor, R("disallowed-call"), isInvocation: true);
                        }
                        if (oc.Type != null)
                        {
                            var visiting = new HashSet<ITypeSymbol>(sameSym);
                            if (!PureFpTaming.ValidatePureType(oc.Type, IsInPureDomain, visiting, out var reason))
                            {
                                AddViolation(oc.Syntax, R("disallowed-type"), reason);
                            }
                        }
                        break;
                    }

                    case IPropertyReferenceOperation pr:
                    {
                        if (pr.Property != null)
                        {
                            ValidateTargetSymbol(pr.Syntax, pr.Property, R("disallowed-call"), isInvocation: false);
                        }
                        break;
                    }

                    case IFieldReferenceOperation fr:
                    {
                        if (fr.Field != null && !fr.Field.IsConst)
                        {
                            if (fr.Field.IsStatic && !fr.Field.IsReadOnly)
                            {
                                AddViolation(fr.Syntax, R("no-mutable-static"), $"access to mutable static field '{fr.Field.Name}' is forbidden");
                            }
                            else if (fr.Field.IsStatic)
                            {
                                ValidateTargetSymbol(fr.Syntax, fr.Field, R("impure-read"), isInvocation: false);
                            }
                        }
                        break;
                    }

                    case IBinaryOperation bin when bin.OperatorMethod != null:
                        ValidateTargetSymbol(bin.Syntax, bin.OperatorMethod, R("disallowed-call"), isInvocation: true);
                        break;

                    case IUnaryOperation un when un.OperatorMethod != null:
                        ValidateTargetSymbol(un.Syntax, un.OperatorMethod, R("disallowed-call"), isInvocation: true);
                        break;

                    case IConversionOperation conv:
                    {
                        if (conv.OperatorMethod != null)
                        {
                            ValidateTargetSymbol(conv.Syntax, conv.OperatorMethod, R("disallowed-call"), isInvocation: true);
                        }
                        if (conv.Type is INamedTypeSymbol { TypeKind: TypeKind.Enum } targetEnum &&
                            conv.Operand.Type != null &&
                            !sameSym.Equals(conv.Operand.Type, targetEnum))
                        {
                            var isSafeConst = conv.Operand.ConstantValue.HasValue &&
                                              IsDefinedEnumConstant(targetEnum, conv.Operand.ConstantValue.Value);
                            if (!isSafeConst)
                            {
                                AddViolation(conv.Syntax, R("unsafe-enum-cast"), $"unchecked cast to enum '{targetEnum.Name}' can violate switch exhaustiveness");
                            }
                        }
                        break;
                    }

                    case IInterpolatedStringOperation interp:
                    {
                        foreach (var part in interp.Parts)
                        {
                            if (part is IInterpolationOperation hole &&
                                hole.Expression.Type != null &&
                                !PureFpTaming.IsScalarOrEnumType(hole.Expression.Type))
                            {
                                AddViolation(hole.Syntax, R("disallowed-call"), $"interpolation of non-scalar type '{hole.Expression.Type.ToDisplayString()}' invokes implicit virtual ToString()");
                            }
                        }
                        break;
                    }

                    case IOperation other when other.Kind == OperationKind.None:
                        AddViolation(other.Syntax, R("disallowed-operation"), $"unsupported/unsafe operation '{other.Syntax.Kind()}' is forbidden in pure domain");
                        break;
                }

                foreach (var child in op.ChildOperations)
                {
                    Walk(child, currentCallable);
                }
            }

            void ValidateTargetSymbol(SyntaxNode site, ISymbol target, string rule, bool isInvocation)
            {
                if (IsInPureDomain(target) || IsInPrelude(target))
                {
                    return;
                }

                if (target is IMethodSymbol ms && IsCompilerSynthesizedRecordMethod(ms) && IsInPureDomain(ms.ContainingType))
                {
                    return;
                }

                var containingType = target.ContainingType;
                if (containingType == null)
                {
                    AddViolation(site, rule, $"unresolved external target '{target.Name}' is not allowlisted");
                    return;
                }

                var metaTypeName = PureFpTaming.MetadataTypeName(containingType);
                var memberName = target.MetadataName;
                if (PureFpTaming.IsAllowedBclMember(metaTypeName, memberName, _policy.ExtraAllowedCallPatterns, isIlAudit: false))
                {
                    return;
                }

                if (!isInvocation && target is IPropertySymbol prop && IsInPureDomain(prop.ContainingType))
                {
                    return;
                }

                AddViolation(site, rule, $"external member '{metaTypeName}.{memberName}' is not in the pure Taming allowlist");
            }

            void ValidateTypeArguments(SyntaxNode site, System.Collections.Immutable.ImmutableArray<ITypeSymbol> typeArgs, string rule)
            {
                foreach (var ta in typeArgs)
                {
                    var visiting = new HashSet<ITypeSymbol>(sameSym);
                    if (!PureFpTaming.ValidatePureType(ta, IsInPureDomain, visiting, out var reason))
                    {
                        AddViolation(site, rule, reason);
                    }
                }
            }

            void ValidateReceiverType(SyntaxNode site, ITypeSymbol? receiverType, string rule)
            {
                if (receiverType == null) return;
                if (IsInPureDomain(receiverType) || IsInPrelude(receiverType)) return;
                var visiting = new HashSet<ITypeSymbol>(sameSym);
                if (!PureFpTaming.ValidatePureType(receiverType, IsInPureDomain, visiting, out var reason))
                {
                    AddViolation(site, rule, reason);
                }
            }

            Walk(rootOp, owningMethod);
        }

        private static bool IsCompilerSynthesizedRecordMethod(IMethodSymbol ms) =>
            ms.IsImplicitlyDeclared && ms.ContainingType.IsRecord;

        private static bool IsAllowedInitializerAssignment(
            ISimpleAssignmentOperation sa,
            IMethodSymbol? currentCallable,
            INamedTypeSymbol? owningType)
        {
            if (sa.Parent is IObjectOrCollectionInitializerOperation)
            {
                return true;
            }
            if (currentCallable == null || owningType == null) return false;
            var isCtorOrInit = currentCallable.MethodKind == MethodKind.Constructor ||
                               (currentCallable.MethodKind == MethodKind.PropertySet && currentCallable.IsInitOnly);
            if (!isCtorOrInit) return false;

            if (sa.Target is IMemberReferenceOperation mref &&
                mref.Instance is IInstanceReferenceOperation { ReferenceKind: InstanceReferenceKind.ContainingTypeInstance } &&
                SymbolEqualityComparer.Default.Equals(mref.Member.ContainingType, owningType))
            {
                return true;
            }
            return false;
        }

        private static bool IsFreshDeconstructionTarget(IOperation target)
        {
            return target switch
            {
                IDeclarationExpressionOperation => true,
                IDiscardOperation => true,
                ITupleOperation tuple => tuple.Elements.All(IsFreshDeconstructionTarget),
                _ => false,
            };
        }

        private static bool IsDefinedEnumConstant(INamedTypeSymbol enumType, object? value)
        {
            if (value == null) return false;
            foreach (var m in enumType.GetMembers().OfType<IFieldSymbol>())
            {
                if (m.HasConstantValue && Equals(m.ConstantValue, value))
                {
                    return true;
                }
            }
            return false;
        }

        private void CheckAnonymousLambdaCaptures(
            IAnonymousFunctionOperation afOp,
            SemanticModel model,
            IMethodSymbol? enclosingCallable,
            bool inShellBoundary,
            string? overrideRule)
        {
            try
            {
                var df = model.AnalyzeDataFlow(afOp.Syntax);
                if (df != null && df.Succeeded)
                {
                    foreach (var cap in df.CapturedInside)
                    {
                        if (inShellBoundary)
                        {
                            AddViolation(
                                afOp.Syntax,
                                overrideRule ?? "impure-delegate-arg",
                                $"lambda passed from Shell into pure HOF captures external symbol '{cap.Name}'");
                            return;
                        }
                        if (cap is IFieldSymbol f && !f.IsReadOnly && !f.IsConst)
                        {
                            AddViolation(afOp.Syntax, overrideRule ?? "no-mutation", $"lambda captures mutable field '{f.Name}'");
                        }
                    }
                }
            }
            catch
            {
                if (inShellBoundary)
                {
                    AddViolation(afOp.Syntax, overrideRule ?? "impure-delegate-arg", "unable to verify capture-freedom of lambda passed from Shell");
                }
            }

            foreach (var p in afOp.Symbol.Parameters)
            {
                var visiting = new HashSet<ITypeSymbol>(SymbolEqualityComparer.Default);
                if (!PureFpTaming.ValidatePureType(p.Type, IsInPureDomain, visiting, out var reason))
                {
                    AddViolation(afOp.Syntax, overrideRule ?? "disallowed-type", reason);
                }
            }
            if (afOp.Symbol.ReturnsVoid)
            {
                AddViolation(afOp.Syntax, overrideRule ?? "no-void", "Action/void lambda is forbidden");
            }
            else
            {
                var visiting = new HashSet<ITypeSymbol>(SymbolEqualityComparer.Default);
                if (!PureFpTaming.ValidatePureType(afOp.Symbol.ReturnType, IsInPureDomain, visiting, out var reason))
                {
                    AddViolation(afOp.Syntax, overrideRule ?? "disallowed-type", reason);
                }
            }
        }

        private void CheckCrossBoundaryCallSites()
        {
            foreach (var tree in _userTrees)
            {
                var model = _models[tree];
                var root = tree.GetRoot();
                var treeIsPure = IsTreeFullyPure(tree);

                foreach (var node in root.DescendantNodes())
                {
                    if (node is not (InvocationExpressionSyntax or BaseObjectCreationExpressionSyntax))
                    {
                        continue;
                    }

                    var op = model.GetOperation(node);
                    IMethodSymbol? targetMethod = op switch
                    {
                        IInvocationOperation inv => inv.TargetMethod,
                        IObjectCreationOperation oc => oc.Constructor,
                        _ => null,
                    };
                    if (targetMethod == null) continue;

                    var targetIsPureEntry = IsInPureDomain(targetMethod) || IsInPrelude(targetMethod);
                    if (!targetIsPureEntry) continue;

                    var callSiteIsPure = treeIsPure || IsSyntaxNodeInsidePureMethod(node, model);

                    if (!callSiteIsPure)
                    {
                        var sameSym = SymbolEqualityComparer.Default;
                        foreach (var ta in targetMethod.TypeArguments)
                        {
                            var visiting = new HashSet<ITypeSymbol>(sameSym);
                            if (!PureFpTaming.ValidatePureType(ta, IsInPureDomain, visiting, out var reason))
                            {
                                AddViolation(node, "disallowed-type", $"Shell call to pure generic '{targetMethod.Name}' passes impure type argument: {reason}");
                            }
                        }
                    }

                    var args = op switch
                    {
                        IInvocationOperation inv => inv.Arguments,
                        IObjectCreationOperation oc => oc.Arguments,
                        _ => default,
                    };
                    if (args.IsDefaultOrEmpty) continue;

                    foreach (var argOp in args)
                    {
                        if (argOp.Parameter == null || !PureFpTaming.IsPureFuncType(argOp.Parameter.Type))
                        {
                            continue;
                        }

                        ValidateFuncArgument(argOp.Value, model, callSiteIsPure);
                    }
                }
            }
        }

        private bool IsSyntaxNodeInsidePureMethod(SyntaxNode node, SemanticModel model)
        {
            for (var cur = node.Parent; cur != null; cur = cur.Parent)
            {
                if (cur is BaseMethodDeclarationSyntax or AccessorDeclarationSyntax or BaseTypeDeclarationSyntax)
                {
                    var sym = model.GetDeclaredSymbol(cur);
                    if (IsInPureDomain(sym)) return true;
                }
            }
            return false;
        }

        private void ValidateFuncArgument(IOperation argValue, SemanticModel model, bool callSiteIsPure)
        {
            var cur = argValue;
            while (cur is IConversionOperation conv) cur = conv.Operand;
            if (cur is IDelegateCreationOperation delCreate) cur = delCreate.Target;
            while (cur is IConversionOperation conv2) cur = conv2.Operand;

            if (cur is IAnonymousFunctionOperation afOp)
            {
                if (!callSiteIsPure)
                {
                    CheckAnonymousLambdaCaptures(afOp, model, null, inShellBoundary: true, overrideRule: "impure-delegate-arg");
                    CheckPureSyntaxTreeSubtree(afOp.Syntax, model, isPureOwner: false, ownerKind: OwnerKind.Method, allowTopReturnVoid: false, overrideRule: "impure-delegate-arg");
                    CheckPureOperationTree(afOp.Body, model, afOp.Symbol, null, overrideRule: "impure-delegate-arg");
                }
                return;
            }

            if (cur is IMethodReferenceOperation mr)
            {
                var target = mr.Method;
                var targetOk = IsInPureDomain(target) || IsInPrelude(target);
                if (!targetOk && target.ContainingType != null)
                {
                    var metaType = PureFpTaming.MetadataTypeName(target.ContainingType);
                    targetOk = PureFpTaming.IsAllowedBclMember(metaType, target.MetadataName, _policy.ExtraAllowedCallPatterns, isIlAudit: false);
                }

                if (!targetOk)
                {
                    AddViolation(cur.Syntax, "impure-delegate-arg", $"method group '{target.ToDisplayString()}' passed as Func<> is not a verified pure method");
                    return;
                }

                if (!target.IsStatic && mr.Instance?.Type != null)
                {
                    var visiting = new HashSet<ITypeSymbol>(SymbolEqualityComparer.Default);
                    if (!PureFpTaming.ValidatePureType(mr.Instance.Type, IsInPureDomain, visiting, out var reason))
                    {
                        AddViolation(cur.Syntax, "impure-delegate-arg", $"instance method group receiver is not deeply immutable: {reason}");
                    }
                }
                return;
            }

            if (callSiteIsPure && cur is IParameterReferenceOperation or ILocalReferenceOperation)
            {
                return;
            }

            AddViolation(cur.Syntax, "impure-delegate-arg", $"unverified delegate expression '{cur.Syntax}' cannot be passed to pure higher-order function");
        }
    }
}
