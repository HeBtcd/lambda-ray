// lambda-ray csharp observer: C# source -> event stream (Roslyn).
using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

var fileArg = Path.GetFullPath(args[0]);
var rel = Path.GetFileName(fileArg);
var tree = CSharpSyntaxTree.ParseText(await File.ReadAllTextAsync(fileArg), path: fileArg);
var refs = ((string?)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") ?? "")
    .Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries)
    .Where(p => Path.GetFileName(p).StartsWith("System.") || Path.GetFileName(p) is "mscorlib.dll" or "netstandard.dll")
    .Select(p => (MetadataReference)MetadataReference.CreateFromFile(p));
var comp = CSharpCompilation.Create("observe", new[] { tree }, refs, new(OutputKind.DynamicallyLinkedLibrary));
var model = comp.GetSemanticModel(tree);

var events = new List<object>();
var methods = tree.GetRoot().DescendantNodes().OfType<MethodDeclarationSyntax>()
    .Where(m => m.Identifier.Text.Length > 0)
    .GroupBy(m => m.Identifier.Text).ToDictionary(g => g.Key, g => g.First());

ISymbol? Sym(SyntaxNode n) => model.GetSymbolInfo(n).Symbol ?? model.GetDeclaredSymbol(n as BaseMethodDeclarationSyntax ?? n);
void Emit(SyntaxNode n, string fn, object e) {
    var p = n.GetLocation().GetLineSpan().StartLinePosition;
    var dict = JsonSerializer.Deserialize<Dictionary<string, object?>>(JsonSerializer.Serialize(e))!;
    dict["at"] = new { file = rel, line = p.Line + 1, col = p.Character + 1 };
    dict["fn"] = fn;
    events.Add(dict);
}

string HomeOf(ISymbol? sym, IMethodSymbol? cur) => sym switch {
    IParameterSymbol p => p.IsThis ? "module" : SymbolEqualityComparer.Default.Equals(p.ContainingSymbol, cur) ? "param" : "closure",
    ILocalSymbol l => SymbolEqualityComparer.Default.Equals(l.ContainingSymbol, cur) ? "local" : "closure",
    IFieldSymbol or IPropertySymbol => "module",
    IMethodSymbol m => HomeOf(m.ContainingType, cur),
    _ => "global",
};

string BindingKind(ISymbol? s) => s switch {
    IMethodSymbol => "function",
    INamedTypeSymbol => "type",
    INamespaceSymbol => "module",
    _ => "value",
};

void WriteTarget(ExpressionSyntax target, string fn, IMethodSymbol? cur) {
    var path = new List<string>();
    ExpressionSyntax? n = target;
    while (n is MemberAccessExpressionSyntax ma) { path.Insert(0, ma.Name.Identifier.Text); n = ma.Expression; }
    if (n is ElementAccessExpressionSyntax ea) {
        path.Insert(0, "(index)");
        n = ea.Expression;
        while (n is MemberAccessExpressionSyntax ma2) { path.Insert(0, ma2.Name.Identifier.Text); n = ma2.Expression; }
    }
    var (name, home) = n switch {
        IdentifierNameSyntax id => (id.Identifier.Text, HomeOf(Sym(id), cur)),
        ThisExpressionSyntax => ("this", "module"),
        _ => (target.ToString(), "unknown"),
    };
    Emit(target, fn, new { kind = "write", name, home, path });
}

bool IsReadPos(IdentifierNameSyntax id) {
    if (id.IsVar) return false;
    if (id.Parent is MemberAccessExpressionSyntax ma && ma.Name == id) return Sym(id) is IFieldSymbol or IPropertySymbol;
    if (id.Parent is ObjectCreationExpressionSyntax o && o.Type == id) return false;
    if (id.Parent is MemberBindingExpressionSyntax or NameColonSyntax or NameEqualsSyntax or VariableDeclaratorSyntax or ParameterSyntax
        or BaseTypeDeclarationSyntax or MethodDeclarationSyntax or LocalFunctionStatementSyntax or PropertyDeclarationSyntax) return false;
    if (id.Parent is InvocationExpressionSyntax inv && inv.Expression == id) return false;
    if (id.Parent is AssignmentExpressionSyntax a && a.Left == id) return false;
    return id.Parent is not ArgumentSyntax arg || arg.RefOrOutKeyword.Kind() is not (SyntaxKind.RefKeyword or SyntaxKind.OutKeyword);
}

void Visit(SyntaxNode node, string fn, IMethodSymbol? cur) {
    if (node is LocalFunctionStatementSyntax lf) { WalkFn(lf, $"{fn}/{lf.Identifier.Text}"); return; }
    if (node is AnonymousFunctionExpressionSyntax) { WalkFn(node, $"{fn}/<fn>"); return; }
    var me = cur ?? model.GetEnclosingSymbol(node.SpanStart) as IMethodSymbol;
    switch (node) {
        case AssignmentExpressionSyntax a: WriteTarget(a.Left, fn, me); Visit(a.Right, fn, cur); return;
        case PrefixUnaryExpressionSyntax or PostfixUnaryExpressionSyntax when node.Kind() is SyntaxKind.PreIncrementExpression
            or SyntaxKind.PreDecrementExpression or SyntaxKind.PostIncrementExpression or SyntaxKind.PostDecrementExpression:
            WriteTarget(((dynamic)node).Operand, fn, me); return;
        case InvocationExpressionSyntax inv:
            if (inv.Expression is IdentifierNameSyntax invId) {
                var sym = Sym(invId);
                if (sym is IParameterSymbol or ILocalSymbol)
                    Emit(inv, fn, new { kind = "call", expression = invId.Identifier.Text, resolved = false, reason = "param", name = invId.Identifier.Text });
                else if (sym is IMethodSymbol m) {
                    var local = methods.ContainsKey(m.Name) && SymbolEqualityComparer.Default.Equals(m.ContainingAssembly, comp.Assembly);
                    Emit(inv, fn, new { kind = "call", expression = invId.Identifier.Text, resolved = true, target = local ? m.Name : $"{m.ContainingType?.Name ?? ""}.{m.Name}", name = m.Name });
                    if (local && m.Name == fn) Emit(inv, fn, new { kind = "recursion", name = m.Name });
                } else Emit(inv, fn, new { kind = "call", expression = invId.Identifier.Text, resolved = false, reason = "dynamic" });
            } else if (inv.Expression is MemberAccessExpressionSyntax ma) {
                var ms = Sym(ma) as IMethodSymbol;
                var recvHome = ma.Expression is IdentifierNameSyntax or ThisExpressionSyntax ? HomeOf(Sym(ma.Expression), me) : "unknown";
                var target = ms is not null ? $"{ms.ContainingType?.Name ?? ma.Expression.ToString()}.{ms.Name}" : $"{ma.Expression}.{ma.Name.Identifier.Text}";
                Emit(inv, fn, new { kind = "call", expression = inv.Expression.ToString(), resolved = ms is not null, target, receiverHome = recvHome, path = new[] { ma.Name.Identifier.Text }, reason = ms is null ? "opaque" : null });
            } else Emit(inv, fn, new { kind = "call", expression = inv.Expression.ToString(), resolved = false, reason = "dynamic" });
            foreach (var a in inv.ArgumentList.Arguments) {
                if (a.RefOrOutKeyword.Kind() is SyntaxKind.RefKeyword or SyntaxKind.OutKeyword)
                    Emit(a, fn, new { kind = "write", name = a.Expression.ToString(), home = HomeOf(Sym(a.Expression), me), path = new[] { "(ref)" } });
                Visit(a.Expression, fn, cur);
            }
            return;
        case ThrowStatementSyntax or ThrowExpressionSyntax: Emit(node, fn, new { kind = "throw" }); break;
        case CatchClauseSyntax: Emit(node, fn, new { kind = "branch", branchKind = "catch" }); break;
        case WhileStatementSyntax: Emit(node, fn, new { kind = "loop", loopKind = "while" }); break;
        case DoStatementSyntax: Emit(node, fn, new { kind = "loop", loopKind = "do" }); break;
        case AwaitExpressionSyntax or YieldStatementSyntax: Emit(node, fn, new { kind = "suspend" }); break;
        case ElementAccessExpressionSyntax ea:
            Emit(node, fn, new { kind = "read", name = ea.Expression.ToString(), home = HomeOf(Sym(ea.Expression), me), path = new[] { ea.ArgumentList.ToString() } }); break;
        case IdentifierNameSyntax readId when IsReadPos(readId):
            var rs = Sym(readId);
            Emit(node, fn, new { kind = "read", name = readId.Identifier.Text, home = HomeOf(rs, me), binding = BindingKind(rs) }); break;
    }
    foreach (var c in node.ChildNodes()) Visit(c, fn, cur);
}

void WalkFn(SyntaxNode fnNode, string fnName) {
    var me = model.GetDeclaredSymbol(fnNode) as IMethodSymbol ?? model.GetSymbolInfo(fnNode).Symbol as IMethodSymbol;
    var body = (SyntaxNode?)fnNode switch {
        MethodDeclarationSyntax m => (SyntaxNode?)m.Body ?? m.ExpressionBody,
        LocalFunctionStatementSyntax l => (SyntaxNode?)l.Body ?? l.ExpressionBody,
        AnonymousFunctionExpressionSyntax a => a.Body,
        _ => fnNode,
    };
    if (body is not null) Visit(body, fnName, me);
}

foreach (var m in methods.Values) {
    Emit(m, m.Identifier.Text, new { kind = "def", name = m.Identifier.Text });
    WalkFn(m, m.Identifier.Text);
}
foreach (var g in tree.GetRoot().ChildNodes().OfType<GlobalStatementSyntax>())
    Visit(g, "<module>", model.GetEnclosingSymbol(g.SpanStart) as IMethodSymbol);

Console.WriteLine(JsonSerializer.Serialize(new { target = new { file = rel, name = "<all>" }, language = "csharp", events, readings = Array.Empty<object>() }));
