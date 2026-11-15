// lambda-ray csharp observer: C# source -> mechanical event stream.
// Usage: dotnet run -- <file.cs> -> evidence JSON (lambdaray.v1).
using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

var fileArg = Path.GetFullPath(args[0]);
var root = Path.GetDirectoryName(fileArg)!;
for (var dir = root; dir is not null; dir = Path.GetDirectoryName(dir))
{
    if (Directory.Exists(Path.Combine(dir, "schema")) || Directory.Exists(Path.Combine(dir, ".git")))
    { root = dir; break; }
}
var text = await File.ReadAllTextAsync(fileArg);
var tree = CSharpSyntaxTree.ParseText(text, path: fileArg);
var refs = ((string?)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") ?? "")
    .Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries)
    .Where(p => Path.GetFileName(p).StartsWith("System.") || Path.GetFileName(p) is "mscorlib.dll" or "netstandard.dll")
    .Select(p => (MetadataReference)MetadataReference.CreateFromFile(p));
var compilation = CSharpCompilation.Create("observe", new[] { tree }, refs,
    new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));
var model = compilation.GetSemanticModel(tree);
var rel = Path.GetRelativePath(root, fileArg).Replace('\\', '/');
if (rel.StartsWith("..")) rel = Path.GetFileName(fileArg);

var events = new List<Dictionary<string, object?>>();
var methods = tree.GetRoot().DescendantNodes().OfType<MethodDeclarationSyntax>()
    .Where(m => m.Identifier.Text.Length > 0)
    .Cast<SyntaxNode>()
    .Concat(tree.GetRoot().DescendantNodes()
        .OfType<LocalFunctionStatementSyntax>()
        .Where(l => l.Parent is GlobalStatementSyntax or CompilationUnitSyntax))
    .GroupBy(m => m switch
    {
        MethodDeclarationSyntax md => md.Identifier.Text,
        LocalFunctionStatementSyntax lf => lf.Identifier.Text,
        _ => "",
    })
    .ToDictionary(g => g.Key, g => g.First());

object Pos(SyntaxNode n)
{
    var p = n.GetLocation().GetLineSpan().StartLinePosition;
    return new Dictionary<string, object?> { ["file"] = rel, ["line"] = p.Line + 1, ["col"] = p.Character + 1 };
}
void Emit(SyntaxNode n, Dictionary<string, object?> e, string fn, List<object> via)
{
    e["at"] = Pos(n); e["fn"] = fn; e["via"] = via.ToList();
    events.Add(e);
}

ISymbol? Sym(SyntaxNode n) => model.GetSymbolInfo(n).Symbol
    ?? model.GetDeclaredSymbol(n as BaseMethodDeclarationSyntax ?? n);

string HomeOf(ISymbol? sym, IMethodSymbol current)
{
    switch (sym)
    {
        case IParameterSymbol p:
            if (p.IsThis) return "module";
            return SymbolEqualityComparer.Default.Equals(p.ContainingSymbol, current) ? "param" : "closure";
        case ILocalSymbol l:
            return SymbolEqualityComparer.Default.Equals(l.ContainingSymbol, current) ? "local" : "closure";
        case IFieldSymbol or IPropertySymbol:
            return "module";
        case INamedTypeSymbol:
            return "global";
        case IMethodSymbol m:
            return HomeOf(m.ContainingType, current);
        default:
            return "global";
    }
}

string BindingKind(ISymbol? sym) => sym switch
{
    IMethodSymbol => "function",
    INamedTypeSymbol => "type",
    INamespaceSymbol => "module",
    _ => "value",
};

IMethodSymbol? MethodOf(SyntaxNode fn) => model.GetDeclaredSymbol(fn) as IMethodSymbol
    ?? (fn is LambdaExpressionSyntax or AnonymousMethodExpressionSyntax
        ? model.GetSymbolInfo(fn).Symbol as IMethodSymbol : null);

var visited = new HashSet<string>();
foreach (var m in methods.Values)
{
    var n = m switch
    {
        MethodDeclarationSyntax md => md.Identifier.Text,
        LocalFunctionStatementSyntax lf => lf.Identifier.Text,
        _ => "<fn>",
    };
    Emit(m, new() { ["kind"] = "def", ["name"] = n, ["defKind"] = "function" }, n, new());
    WalkFn(m, n, new());
}
// top-level statements are the module's body: observe them under <module>
foreach (var g in tree.GetRoot().ChildNodes().OfType<GlobalStatementSyntax>())
    Visit(g, "<module>", new(), model.GetEnclosingSymbol(g.SpanStart) as IMethodSymbol);

void WalkFn(SyntaxNode fnNode, string fnName, List<object> via)
{
    var me = MethodOf(fnNode);
    var plist = fnNode switch
    {
        MethodDeclarationSyntax m => m.ParameterList.Parameters,
        LocalFunctionStatementSyntax l => l.ParameterList.Parameters,
        SimpleLambdaExpressionSyntax s => new SeparatedSyntaxList<ParameterSyntax>()
            .Insert(0, s.Parameter),
        ParenthesizedLambdaExpressionSyntax p => p.ParameterList.Parameters,
        _ => default(SeparatedSyntaxList<ParameterSyntax>),
    };
    for (var i = 0; i < plist.Count; i++)
        Emit(plist[i], new()
        {
            ["kind"] = "param", ["name"] = plist[i].Identifier.Text, ["index"] = i,
            ["hasDefault"] = plist[i].Default is not null,
        }, fnName, via);
    var body = (SyntaxNode?)fnNode switch
    {
        MethodDeclarationSyntax m => (SyntaxNode?)m.Body ?? m.ExpressionBody,
        LocalFunctionStatementSyntax l => (SyntaxNode?)l.Body ?? l.ExpressionBody,
        AnonymousFunctionExpressionSyntax a => a.Body,
        _ => fnNode,
    };
    if (body is ArrowExpressionClauseSyntax)
        Emit(body, new() { ["kind"] = "return" }, fnName, via);
    if (body is not null) Visit(body, fnName, via, me);
}

void Visit(SyntaxNode node, string fnName, List<object> via, IMethodSymbol? me)
{
    if (node is LocalFunctionStatementSyntax lf)
    {
        Emit(lf, new() { ["kind"] = "alloc", ["shape"] = "function" }, fnName, via);
        WalkFn(lf, $"{fnName}/{lf.Identifier.Text}", via);
        return;
    }
    if (node is AnonymousFunctionExpressionSyntax)
    {
        Emit(node, new() { ["kind"] = "alloc", ["shape"] = "function" }, fnName, via);
        WalkFn(node, $"{fnName}/<fn>", via);
        return;
    }
    void Ev(Dictionary<string, object?> e) => Emit(node, e, fnName, via);
    var cur = me ?? model.GetEnclosingSymbol(node.SpanStart) as IMethodSymbol;

    switch (node)
    {
        case AssignmentExpressionSyntax a:
            WriteTarget(a.Left, Ev, cur);
            Visit(a.Right, fnName, via, me);
            return;
        case PrefixUnaryExpressionSyntax or PostfixUnaryExpressionSyntax
            when node.Kind() is SyntaxKind.PreIncrementExpression or SyntaxKind.PreDecrementExpression
                or SyntaxKind.PostIncrementExpression or SyntaxKind.PostDecrementExpression:
            WriteTarget(((dynamic)node).Operand, Ev, cur);
            return;
        case InvocationExpressionSyntax inv:
            CallEvent(inv, Ev, fnName, via, cur);
            foreach (var a in inv.ArgumentList.Arguments)
            {
                if (a.RefOrOutKeyword.Kind() is SyntaxKind.RefKeyword or SyntaxKind.OutKeyword)
                {
                    var s = Sym(a.Expression);
                    Emit(a, new()
                    {
                        ["kind"] = "write", ["name"] = a.Expression.ToString(),
                        ["home"] = HomeOf(s, cur!), ["path"] = new[] { "(ref)" },
                    }, fnName, via);
                }
                Visit(a.Expression, fnName, via, me);
            }
            return;
        case ObjectCreationExpressionSyntax or ImplicitObjectCreationExpressionSyntax:
            Ev(new() { ["kind"] = "alloc", ["shape"] = "object" });
            break;
        case ArrayCreationExpressionSyntax or ImplicitArrayCreationExpressionSyntax:
            Ev(new() { ["kind"] = "alloc", ["shape"] = "array" });
            break;
        case ReturnStatementSyntax:
            Ev(new() { ["kind"] = "return" });
            break;
        case ThrowStatementSyntax or ThrowExpressionSyntax:
            Ev(new() { ["kind"] = "throw" });
            break;
        case IfStatementSyntax:
            Ev(new() { ["kind"] = "branch", ["branchKind"] = "if" });
            break;
        case ConditionalExpressionSyntax:
            Ev(new() { ["kind"] = "branch", ["branchKind"] = "ternary" });
            break;
        case SwitchStatementSyntax or SwitchExpressionSyntax:
            Ev(new() { ["kind"] = "branch", ["branchKind"] = "switch" });
            break;
        case CatchClauseSyntax:
            Ev(new() { ["kind"] = "branch", ["branchKind"] = "catch" });
            break;
        case BinaryExpressionSyntax b when b.Kind() is SyntaxKind.LogicalAndExpression
            or SyntaxKind.LogicalOrExpression or SyntaxKind.CoalesceExpression:
            Ev(new() { ["kind"] = "branch", ["branchKind"] = "logical" });
            break;
        case ForStatementSyntax:
            Ev(new() { ["kind"] = "loop", ["loopKind"] = "for" });
            break;
        case ForEachStatementSyntax or ForEachVariableStatementSyntax:
            Ev(new() { ["kind"] = "loop", ["loopKind"] = "for-of" });
            break;
        case WhileStatementSyntax:
            Ev(new() { ["kind"] = "loop", ["loopKind"] = "while" });
            break;
        case DoStatementSyntax:
            Ev(new() { ["kind"] = "loop", ["loopKind"] = "do" });
            break;
        case AwaitExpressionSyntax:
            Ev(new() { ["kind"] = "suspend", ["suspendKind"] = "await" });
            break;
        case YieldStatementSyntax:
            Ev(new() { ["kind"] = "suspend", ["suspendKind"] = "yield" });
            break;
        case ElementAccessExpressionSyntax ea:
        {
            var baseSym = Sym(ea.Expression);
            Ev(new()
            {
                ["kind"] = "read", ["name"] = ea.Expression.ToString(),
                ["home"] = HomeOf(baseSym, cur!),
                ["path"] = new[] { ea.ArgumentList.ToString() },
            });
            break;
        }
        case IdentifierNameSyntax id when IsReadPosition(id):
        {
            var s = Sym(id);
            Ev(new()
            {
                ["kind"] = "read", ["name"] = id.Identifier.Text,
                ["home"] = HomeOf(s, cur!), ["binding"] = BindingKind(s),
            });
            break;
        }
    }
    foreach (var c in node.ChildNodes())
        Visit(c, fnName, via, me);
}

bool IsReadPosition(IdentifierNameSyntax id)
{
    if (id.IsVar) return false;
    if (id.Parent is MemberAccessExpressionSyntax ma && ma.Name == id)
    {
        var s = Sym(id);
        return s is IFieldSymbol or IPropertySymbol; // member reads count even in name position
    }
    if (id.Parent is ObjectCreationExpressionSyntax o && o.Type == id) return false;
    if (id.Parent is MemberBindingExpressionSyntax) return false;
    if (id.Parent is NameColonSyntax or NameEqualsSyntax) return false;
    if (id.Parent is InvocationExpressionSyntax inv && inv.Expression == id) return false;
    if (id.Parent is AssignmentExpressionSyntax a && a.Left == id) return false;
    if (id.Parent is ArgumentSyntax arg
        && arg.RefOrOutKeyword.Kind() is SyntaxKind.RefKeyword or SyntaxKind.OutKeyword) return false;
    if (id.Parent is VariableDeclaratorSyntax or ParameterSyntax) return false;
    if (id.Parent is BaseTypeDeclarationSyntax or MethodDeclarationSyntax
        or LocalFunctionStatementSyntax or PropertyDeclarationSyntax) return false;
    return true;
}

void WriteTarget(ExpressionSyntax target, Action<Dictionary<string, object?>> ev, IMethodSymbol? me)
{
    if (target is IdentifierNameSyntax id)
    {
        ev(new()
        {
            ["kind"] = "write", ["name"] = id.Identifier.Text,
            ["home"] = HomeOf(Sym(id), me!), ["path"] = Array.Empty<string>(),
        });
        return;
    }
    var (baseText, path) = DeepestBase(target);
    var baseSym = baseText is null or "this" ? null : model.GetSymbolInfo(
        target.DescendantNodesAndSelf().OfType<IdentifierNameSyntax>()
            .FirstOrDefault(i => i.Identifier.Text == baseText)).Symbol;
    ev(new()
    {
        ["kind"] = "write", ["name"] = baseText ?? target.ToString(),
        ["home"] = baseText == "this" ? "module"
            : baseSym is null ? "unknown" : HomeOf(baseSym, me!),
        ["path"] = path,
    });
}

(string?, string[]) DeepestBase(ExpressionSyntax node)
{
    var path = new List<string>();
    ExpressionSyntax? n = node;
    while (n is MemberAccessExpressionSyntax ma) { path.Insert(0, ma.Name.Identifier.Text); n = ma.Expression; }
    if (n is ElementAccessExpressionSyntax ea)
    {
        path.Insert(0, "(index)");
        n = ea.Expression;
        while (n is MemberAccessExpressionSyntax ma2) { path.Insert(0, ma2.Name.Identifier.Text); n = ma2.Expression; }
    }
    return n switch
    {
        IdentifierNameSyntax id => (id.Identifier.Text, path.ToArray()),
        ThisExpressionSyntax => ("this", path.ToArray()),
        _ => (null, Array.Empty<string>()),
    };
}

void CallEvent(InvocationExpressionSyntax inv, Action<Dictionary<string, object?>> ev,
               string fnName, List<object> via, IMethodSymbol? me)
{
    var expr = inv.Expression;
    if (expr is IdentifierNameSyntax id)
    {
        var s = Sym(id);
        if (s is IParameterSymbol or ILocalSymbol)
        {
            ev(new()
            {
                ["kind"] = "call", ["expression"] = id.Identifier.Text, ["resolved"] = false,
                ["reason"] = "param", ["name"] = id.Identifier.Text,
            });
            return;
        }
        if (s is IMethodSymbol m)
        {
            var target = $"{m.ContainingType?.Name ?? ""}.{m.Name}";
            var local = methods.ContainsKey(m.Name) && SymbolEqualityComparer.Default.Equals(
                m.ContainingAssembly, compilation.Assembly);
            ev(new()
            {
                ["kind"] = "call", ["expression"] = id.Identifier.Text, ["resolved"] = true,
                ["target"] = local ? m.Name : target, ["name"] = m.Name,
            });
            if (local) Follow(m.Name, inv, fnName, via, ev);
            return;
        }
        ev(new()
        {
            ["kind"] = "call", ["expression"] = id.Identifier.Text, ["resolved"] = false,
            ["reason"] = "dynamic",
        });
        return;
    }
    if (expr is MemberAccessExpressionSyntax ma)
    {
        var recv = ma.Expression;
        var recvSym = Sym(recv);
        var recvHome = recv is IdentifierNameSyntax or ThisExpressionSyntax
            ? HomeOf(recvSym, me!) : "unknown";
        var ms = Sym(ma) as IMethodSymbol;
        var target = ms is not null
            ? $"{ms.ContainingType?.Name ?? recv.ToString()}.{ms.Name}"
            : $"{recv}.{ma.Name.Identifier.Text}";
        var call = new Dictionary<string, object?>
        {
            ["kind"] = "call", ["expression"] = expr.ToString(),
            ["resolved"] = ms is not null, ["target"] = target,
            ["receiverHome"] = recvHome,
            ["path"] = new[] { ma.Name.Identifier.Text },
        };
        if (ms is null) call["reason"] = "opaque";
        ev(call);
        return;
    }
    ev(new()
    {
        ["kind"] = "call", ["expression"] = expr.ToString(), ["resolved"] = false,
        ["reason"] = "dynamic",
    });
}

void Follow(string name, SyntaxNode callNode, string fnName, List<object> via,
            Action<Dictionary<string, object?>> ev)
{
    if (!methods.TryGetValue(name, out var target)) return;
    if (!visited.Add(name))
    {
        ev(new() { ["kind"] = "recursion", ["name"] = name });
        return;
    }
    WalkFn(target, name, new List<object>(via)
    {
        new Dictionary<string, object?> { ["fn"] = name, ["at"] = Pos(callNode) },
    });
    visited.Remove(name);
}

Console.WriteLine(JsonSerializer.Serialize(new Dictionary<string, object?>
{
    ["target"] = new Dictionary<string, object?> { ["file"] = rel, ["name"] = "<all>" },
    ["language"] = "csharp",
    ["events"] = events,
    ["readings"] = Array.Empty<object>(),
}, new JsonSerializerOptions { WriteIndented = true }));
