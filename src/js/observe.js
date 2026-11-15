import { createRequire } from 'node:module';
import { relative, sep } from 'node:path';

const ts = createRequire(import.meta.url)('typescript');
const K = ts.SyntaxKind;
const FN_LIKE = new Set([K.FunctionDeclaration, K.FunctionExpression, K.ArrowFunction, K.MethodDeclaration, K.GetAccessor, K.SetAccessor]);
const ASSIGN = new Set([K.EqualsToken, K.PlusEqualsToken, K.MinusEqualsToken, K.AsteriskEqualsToken, K.SlashEqualsToken, K.PercentEqualsToken, K.QuestionQuestionEqualsToken, K.AmpersandAmpersandEqualsToken, K.BarBarEqualsToken]);

function containingFn(node) {
  for (let n = node.parent; n; n = n.parent) if (FN_LIKE.has(n.kind)) return n;
  return null;
}

function homeOf(id, checker) {
  const decl = checker.getSymbolAtLocation(id)?.getDeclarations()?.[0];
  if (!decl) return 'global';
  if (ts.isImportSpecifier(decl) || ts.isImportClause(decl) || ts.isNamespaceImport(decl)) return 'import';
  if (decl.kind === K.Parameter) return containingFn(decl) === containingFn(id) ? 'param' : 'closure';
  if (decl.getSourceFile() !== id.getSourceFile()) return 'global';
  const owner = containingFn(decl);
  return !owner ? 'module' : owner === containingFn(id) ? 'local' : 'closure';
}

function bindingKind(sym) {
  const decl = sym?.getDeclarations()?.[0];
  if (!decl) return 'value';
  if (FN_LIKE.has(decl.kind) || (ts.isVariableDeclaration(decl) && decl.initializer && FN_LIKE.has(decl.initializer.kind))) return 'function';
  if (ts.isTypeAliasDeclaration(decl) || ts.isInterfaceDeclaration(decl)) return 'type';
  return ts.isModuleDeclaration(decl) ? 'module' : 'value';
}

function isRead(id) {
  const p = id.parent;
  if (!p) return false;
  if ((ts.isPropertyAccessExpression(p) || ts.isPropertyAssignment(p)) && p.name === id) return false;
  if (ts.isImportSpecifier(p) || p.kind === K.Parameter || ts.isVariableDeclaration(p)) return false;
  if (ts.isBinaryExpression(p) && p.left === id && ASSIGN.has(p.operatorToken.kind)) return false;
  return !(ts.isCallExpression(p) && p.expression === id);
}

export function observe(entryFile, root = process.cwd()) {
  const program = ts.createProgram({
    rootNames: [entryFile],
    options: { target: K.ESNext, module: K.ESNext, strict: true, skipLibCheck: true, types: [], allowJs: true },
  });
  const checker = program.getTypeChecker();
  const sf = program.getSourceFile(entryFile);
  if (!sf) throw new Error(`file not found: ${entryFile}`);
  const file = relative(root, entryFile).split(sep).join('/');
  const events = [];
  const ev = (node, fn, base) => {
    const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart());
    events.push({ at: { file, line: line + 1, col: character + 1 }, fn, ...base });
  };

  function writeTarget(target, fn) {
    if (ts.isIdentifier(target)) return ev(target, fn, { kind: 'write', name: target.text, home: homeOf(target, checker), path: [] });
    const path = [];
    let n = target;
    while (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
      path.unshift(ts.isPropertyAccessExpression(n) ? n.name.text : '(index)');
      n = n.expression;
    }
    const name = ts.isIdentifier(n) ? n.text : n.getText();
    ev(target, fn, { kind: 'write', name, home: ts.isIdentifier(n) ? homeOf(n, checker) : 'unknown', path });
  }

  function callEvent(node, fn) {
    const expr = node.expression;
    if (ts.isIdentifier(expr)) {
      const decl = checker.getSymbolAtLocation(expr)?.getDeclarations()?.[0];
      if (decl?.kind === K.Parameter) return ev(node, fn, { kind: 'call', expression: expr.text, resolved: false, reason: 'param', name: expr.text });
      ev(node, fn, { kind: 'call', expression: expr.text, resolved: true, target: expr.text, name: expr.text });
      if (expr.text === fn) ev(node, fn, { kind: 'recursion', name: expr.text });
      return;
    }
    if (ts.isPropertyAccessExpression(expr)) {
      const recv = expr.expression;
      const recvHome = ts.isIdentifier(recv) ? homeOf(recv, checker) : 'unknown';
      const decl = checker.getSymbolAtLocation(expr.name)?.getDeclarations()?.[0];
      const target = ts.isIdentifier(recv) && ['global', 'module', 'import'].includes(recvHome)
        ? `${recv.text}.${expr.name.text}`
        : `${checker.typeToString(checker.getTypeAtLocation(recv))}.${expr.name.text}`;
      return ev(node, fn, { kind: 'call', expression: expr.getText(), resolved: !!decl, target, reason: decl ? undefined : 'opaque', receiverHome: recvHome, path: [expr.name.text] });
    }
    ev(node, fn, { kind: 'call', expression: expr.getText(), resolved: false, reason: 'dynamic' });
  }

  function visit(node, fn) {
    if (FN_LIKE.has(node.kind)) {
      const name = node.name?.text ?? (ts.isVariableDeclaration(node.parent) ? node.parent.name.getText() : '<fn>');
      const full = fn ? `${fn}/${name}` : name;
      if (!fn) ev(node, full, { kind: 'def', name: full });
      if (node.body) ts.forEachChild(node.body, (c) => visit(c, full));
      return;
    }
    if (ts.isBinaryExpression(node) && ASSIGN.has(node.operatorToken.kind)) {
      writeTarget(node.left, fn);
      return visit(node.right, fn);
    }
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && (node.operator === K.PlusPlusToken || node.operator === K.MinusMinusToken))
      return writeTarget(node.operand, fn);
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      callEvent(node, fn);
      node.arguments?.forEach((a) => visit(a, fn));
      return;
    }
    if (ts.isThrowStatement(node)) ev(node, fn, { kind: 'throw' });
    else if (node.kind === K.CatchClause) ev(node, fn, { kind: 'branch', branchKind: 'catch' });
    else if (ts.isWhileStatement(node)) ev(node, fn, { kind: 'loop', loopKind: 'while' });
    else if (ts.isDoStatement(node)) ev(node, fn, { kind: 'loop', loopKind: 'do' });
    else if (node.kind === K.YieldExpression || ts.isAwaitExpression(node)) ev(node, fn, { kind: 'suspend' });
    else if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression))
      ev(node, fn, { kind: 'read', name: node.expression.text, home: homeOf(node.expression, checker), path: [node.argumentExpression.getText()] });
    else if (ts.isIdentifier(node) && isRead(node))
      ev(node, fn, { kind: 'read', name: node.text, home: homeOf(node, checker), binding: bindingKind(checker.getSymbolAtLocation(node)) });
    ts.forEachChild(node, (c) => visit(c, fn));
  }

  ts.forEachChild(sf, (c) => visit(c, ''));
  return events;
}
