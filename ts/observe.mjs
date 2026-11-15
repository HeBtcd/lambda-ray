import { createRequire } from 'node:module';
import { resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoRoot } from './repo-root.mjs';

const require = createRequire(import.meta.url);
const ts = require('typescript');

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROOT = repoRoot(HERE);
const posix = (p) => p.split(sep).join('/');

// ---------------------------------------------------------------- scope/home

const FN_LIKE = new Set([
  ts.SyntaxKind.FunctionDeclaration, ts.SyntaxKind.FunctionExpression,
  ts.SyntaxKind.ArrowFunction, ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.GetAccessor, ts.SyntaxKind.SetAccessor,
]);

function containingFn(node) {
  let n = node.parent;
  while (n) {
    if (FN_LIKE.has(n.kind)) return n;
    n = n.parent;
  }
  return null;
}

function homeOf(id, checker) {
  const sym = checker.getSymbolAtLocation(id);
  const decls = sym?.getDeclarations() ?? [];
  const decl = decls[0];
  if (!decl) return 'global';
  if (ts.isImportSpecifier(decl) || ts.isImportClause(decl) || ts.isNamespaceImport(decl))
    return 'import';
  if (decl.kind === ts.SyntaxKind.Parameter) {
    const owner = containingFn(decl);
    return owner === containingFn(id) ? 'param' : 'closure';
  }
  if (decl.getSourceFile() !== id.getSourceFile()) return 'global';
  const owner = containingFn(decl);
  if (!owner) return 'module';
  return owner === containingFn(id) ? 'local' : 'closure';
}

function bindingKind(sym) {
  const decl = sym?.getDeclarations()?.[0];
  if (!decl) return 'value';
  if (FN_LIKE.has(decl.kind)) return 'function';
  if (ts.isVariableDeclaration(decl)) {
    const init = decl.initializer;
    if (init && FN_LIKE.has(init.kind)) return 'function';
    return 'value';
  }
  if (ts.isTypeAliasDeclaration(decl) || ts.isInterfaceDeclaration(decl)) return 'type';
  if (ts.isModuleDeclaration(decl)) return 'module';
  return 'value';
}

// ---------------------------------------------------------------- collection

function collectFns(sf) {
  const fns = [];
  const visit = (node) => {
    if (!node) return;
    if (ts.isFunctionDeclaration(node) && node.name)
      fns.push({ name: node.name.text, node });
    if (ts.isVariableDeclaration(node) && node.initializer && FN_LIKE.has(node.initializer.kind))
      fns.push({ name: node.name.text, node: node.initializer });
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return fns;
}

// ---------------------------------------------------------------- observation

const ASSIGN_OPS = new Set([
  ts.SyntaxKind.EqualsToken, ts.SyntaxKind.PlusEqualsToken, ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken, ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.BarBarEqualsToken,
]);

const pos = (sf, file, node) => {
  const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart());
  return { file, line: line + 1, col: character + 1 };
};

export function observe(entryFile) {
  const program = ts.createProgram({
    rootNames: [entryFile],
    options: {
      target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext,
      strict: true, skipLibCheck: true, types: [], allowJs: true,
    },
  });
  const checker = program.getTypeChecker();
  const sf = program.getSourceFile(entryFile);
  const file = posix(relative(ROOT, entryFile));
  const fns = collectFns(sf);
  const byName = new Map(fns.map((f) => [f.name, f.node]));
  const events = [];

  const emit = (node, base) => events.push({ at: pos(sf, file, node), via: [], ...base });

  // module-level edges
  ts.forEachChild(sf, (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const names = node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)
        ? node.importClause.namedBindings.elements.map((e) => e.name.text) : [];
      emit(node, { kind: 'import', fn: '<module>', module: node.moduleSpecifier.text, names });
    }
  });

  const visited = new Set();

  for (const { name, node } of fns) {
    emit(node, { kind: 'def', fn: name, name, defKind: 'function' });
    walkFn(node, name, []);
  }

  function walkFn(fnNode, fnName, via) {
    const params = fnNode.parameters ?? [];
    params.forEach((p, index) => {
      emit(p, {
        kind: 'param', fn: fnName, name: p.name.getText(), index,
        optional: !!p.questionToken, hasDefault: !!p.initializer,
      });
    });
    const body = fnNode.body ?? fnNode;
    if (body && body.kind !== ts.SyntaxKind.Block)
      emit(body, { kind: 'return', fn: fnName }); // arrow implicit return
    visit(body, fnName, via);
  }

  function visit(node, fnName, via) {
    if (FN_LIKE.has(node.kind) && node !== undefined) {
      // nested function: its body is observed under its own name
      const nested = node;
      const nestedName = nested.name?.text ?? '<fn>';
      if (nested.body) walkFn(nested, `${fnName}/${nestedName}`, via);
      emit(node, { kind: 'alloc', fn: fnName, shape: 'function', via });
      return;
    }
    const ev = (base) => events.push({ at: pos(sf, file, node), fn: fnName, via: [...via], ...base });

    if (ts.isBinaryExpression(node) && ASSIGN_OPS.has(node.operatorToken.kind)) {
      writeTarget(node.left, ev);
      visit(node.right, fnName, via);
      return;
    }
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
        && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
      writeTarget(node.operand, ev);
      return;
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      callEvent(node, ev, fnName, via);
      node.arguments?.forEach((a) => visit(a, fnName, via));
      if (ts.isNewExpression(node)) ev({ kind: 'alloc', shape: 'object' });
      return;
    }
    if (ts.isReturnStatement(node)) { ev({ kind: 'return' }); node.expression && visit(node.expression, fnName, via); return; }
    if (ts.isThrowStatement(node)) { ev({ kind: 'throw' }); node.expression && visit(node.expression, fnName, via); return; }
    if (ts.isIfStatement(node)) ev({ kind: 'branch', branchKind: 'if' });
    else if (ts.isConditionalExpression(node)) ev({ kind: 'branch', branchKind: 'ternary' });
    else if (ts.isSwitchStatement(node)) ev({ kind: 'branch', branchKind: 'switch' });
    else if (node.kind === ts.SyntaxKind.CatchClause) ev({ kind: 'branch', branchKind: 'catch' });
    else if (ts.isBinaryExpression(node)
             && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken]
                 .includes(node.operatorToken.kind))
      ev({ kind: 'branch', branchKind: 'logical' });
    else if (ts.isForStatement(node)) ev({ kind: 'loop', loopKind: 'for' });
    else if (ts.isForOfStatement(node)) ev({ kind: 'loop', loopKind: 'for-of' });
    else if (ts.isForInStatement(node)) ev({ kind: 'loop', loopKind: 'for-in' });
    else if (ts.isWhileStatement(node)) ev({ kind: 'loop', loopKind: 'while' });
    else if (ts.isDoStatement(node)) ev({ kind: 'loop', loopKind: 'do' });
    else if (node.kind === ts.SyntaxKind.YieldExpression) ev({ kind: 'suspend', suspendKind: 'yield' });
    else if (ts.isAwaitExpression(node)) ev({ kind: 'suspend', suspendKind: 'await' });
    else if (ts.isObjectLiteralExpression(node)) ev({ kind: 'alloc', shape: 'object' });
    else if (ts.isArrayLiteralExpression(node)) ev({ kind: 'alloc', shape: 'array' });
    else if (ts.isElementAccessExpression(node)) {
      const base = ts.isIdentifier(node.expression) ? node.expression : null;
      if (base) ev({ kind: 'read', name: base.text, home: homeOf(base, checker),
                    path: [node.argumentExpression.getText()] });
    }
    else if (ts.isIdentifier(node) && isReadPosition(node)) {
      const sym = checker.getSymbolAtLocation(node);
      ev({ kind: 'read', name: node.text, home: homeOf(node, checker), binding: bindingKind(sym) });
    }
    ts.forEachChild(node, (c) => visit(c, fnName, via));
  }

  function isReadPosition(id) {
    const p = id.parent;
    if (!p) return false;
    if (ts.isPropertyAccessExpression(p) && p.name === id) return false;
    if (ts.isPropertyAssignment(p) && p.name === id) return false;
    if (ts.isImportSpecifier(p) || p.kind === ts.SyntaxKind.Parameter || ts.isVariableDeclaration(p)) return false;
    if (ts.isBinaryExpression(p) && p.left === id && ASSIGN_OPS.has(p.operatorToken.kind)) return false;
    if (ts.isCallExpression(p) && p.expression === id) return false; // callee: call event covers it
    return true;
  }

  function writeTarget(target, ev) {
    if (ts.isIdentifier(target)) {
      ev({ kind: 'write', name: target.text, home: homeOf(target, checker), path: [] });
    } else if (ts.isPropertyAccessExpression(target)) {
      const base = deepestBase(target);
      ev({ kind: 'write', name: base.text, home: homeOf(base, checker), path: propPath(target) });
    } else if (ts.isElementAccessExpression(target)) {
      const base = deepestBase(target);
      ev({ kind: 'write', name: base.text, home: homeOf(base, checker), path: [...propPath(target), '(index)'] });
    } else {
      ev({ kind: 'write', name: target.getText(), home: 'unknown', path: [] });
    }
  }

  function deepestBase(node) {
    let n = node;
    while (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
      n = n.expression ?? n.object ?? n;
      if (n === node) break;
    }
    return ts.isIdentifier(n) ? n : { text: n.getText(), getStart: () => n.getStart() };
  }

  function propPath(node) {
    const parts = [];
    let n = node;
    while (ts.isPropertyAccessExpression(n)) { parts.unshift(n.name.text); n = n.expression; }
    return parts;
  }

  function callEvent(node, ev, fnName, via) {
    const expr = node.expression;
    if (ts.isIdentifier(expr)) {
      const sym = checker.getSymbolAtLocation(expr);
      const decl = sym?.getDeclarations()?.[0];
      if (decl && decl.kind === ts.SyntaxKind.Parameter) {
        ev({ kind: 'call', expression: expr.text, resolved: false, reason: 'param', name: expr.text });
        return;
      }
      ev({ kind: 'call', expression: expr.text, resolved: true, target: expr.text, name: expr.text });
      follow(expr.text, node, fnName, via, ev);
      return;
    }
    if (ts.isPropertyAccessExpression(expr)) {
      const recv = expr.expression;
      const recvHome = ts.isIdentifier(recv) ? homeOf(recv, checker) : 'unknown';
      const sym = checker.getSymbolAtLocation(expr.name);
      const decl = sym?.getDeclarations()?.[0];
      const target = ts.isIdentifier(recv) && (recvHome === 'global' || recvHome === 'module' || recvHome === 'import')
        ? `${recv.text}.${expr.name.text}`
        : `${checker.typeToString(checker.getTypeAtLocation(recv))}.${expr.name.text}`;
      ev({
        kind: 'call', expression: expr.getText(), resolved: !!decl, target,
        reason: decl ? undefined : 'opaque', receiverHome: recvHome, path: [expr.name.text],
      });
      return;
    }
    ev({ kind: 'call', expression: expr.getText(), resolved: false, reason: 'dynamic' });
  }

  function follow(name, callNode, fnName, via, ev) {
    const target = byName.get(name);
    if (!target) return;
    if (visited.has(name)) { ev({ kind: 'recursion', name }); return; }
    visited.add(name);
    walkFn(target, name, [...via, { fn: name, at: pos(sf, file, callNode) }]);
    visited.delete(name);
  }

  return events;
}

// ---------------------------------------------------------------- cli

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const file = resolve(process.argv[2]);
  const events = observe(file);
  console.log(JSON.stringify({ target: { file: posix(relative(ROOT, file)), name: '<all>' },
    language: 'ts', events, readings: [] }, null, 1));
}
