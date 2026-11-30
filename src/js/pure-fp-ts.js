import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ts = createRequire(import.meta.url)('typescript');
const HERE = dirname(fileURLToPath(import.meta.url));
const K = ts.SyntaxKind;

const TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.jsx']);
const FN_LIKE = new Set([
  K.FunctionDeclaration,
  K.FunctionExpression,
  K.ArrowFunction,
  K.MethodDeclaration,
  K.GetAccessor,
  K.SetAccessor,
  K.Constructor,
]);

const ASSIGNMENT_OPERATORS = new Set([
  K.EqualsToken,
  K.PlusEqualsToken,
  K.MinusEqualsToken,
  K.AsteriskEqualsToken,
  K.AsteriskAsteriskEqualsToken,
  K.SlashEqualsToken,
  K.PercentEqualsToken,
  K.LessThanLessThanEqualsToken,
  K.GreaterThanGreaterThanEqualsToken,
  K.GreaterThanGreaterThanGreaterThanEqualsToken,
  K.AmpersandEqualsToken,
  K.CaretEqualsToken,
  K.BarEqualsToken,
  K.QuestionQuestionEqualsToken,
  K.AmpersandAmpersandEqualsToken,
  K.BarBarEqualsToken,
]);

const BANNED_TYPE_NAMES = new Set([
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'Date',
  'RegExp',
  'Promise',
  'Generator',
  'AsyncGenerator',
  'Iterator',
  'Iterable',
  'ArrayBuffer',
  'SharedArrayBuffer',
  'DataView',
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
  'Proxy',
]);

const ALLOWED_EXTERNAL_CALLS = [
  /^Math\.(abs|acos|acosh|asin|asinh|atan|atan2|atanh|cbrt|ceil|clz32|cos|cosh|exp|expm1|floor|fround|hypot|imul|log|log1p|log2|log10|max|min|pow|round|sign|sin|sinh|sqrt|tan|tanh|trunc)$/,
  /^(Number|NumberConstructor)\.(isFinite|isInteger|isNaN|isSafeInteger|parseFloat|parseInt)$/,
  /^(String|StringConstructor)\.(fromCharCode|fromCodePoint)$/,
  /^Object\.(entries|keys|values|fromEntries|is)$/,
  /^Array\.(isArray|from)$/,
  /^(Array|ReadonlyArray)\.(at|concat|every|filter|find|findIndex|flat|flatMap|includes|indexOf|join|lastIndexOf|map|reduce|reduceRight|slice|some)$/,
  /^String\.(at|charAt|charCodeAt|codePointAt|concat|endsWith|includes|indexOf|lastIndexOf|padEnd|padStart|repeat|replace|replaceAll|slice|split|startsWith|substring|toLocaleLowerCase|toLocaleUpperCase|toLowerCase|toString|toUpperCase|trim|trimEnd|trimStart)$/,
  /^(Number|Boolean|String|BigInt|parseInt|parseFloat)$/,
];

const ALLOWED_EXTERNAL_VALUES = [
  /^Math\.(E|LN2|LN10|LOG2E|LOG10E|PI|SQRT1_2|SQRT2)$/,
  /^(Number|NumberConstructor)\.(EPSILON|MAX_SAFE_INTEGER|MAX_VALUE|MIN_SAFE_INTEGER|MIN_VALUE|NaN|NEGATIVE_INFINITY|POSITIVE_INFINITY)$/,
  /^(Array|ReadonlyArray|String)\.length$/,
  /^(undefined|NaN|Infinity)$/,
];

function normalizePath(file) {
  return file.replace(/\\/g, '/');
}

function canonicalPath(file) {
  try {
    return normalizePath(realpathSync(file));
  } catch {
    return normalizePath(resolve(file));
  }
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function locOf(sf, node) {
  const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  return { line: line + 1, col: character + 1 };
}

function compilePattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0) return null;
  if (pattern.startsWith('/') && pattern.endsWith('/') && pattern.length > 2) {
    try {
      return new RegExp(pattern.slice(1, -1));
    } catch {
      return null;
    }
  }
  if (pattern.includes('*')) {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`);
  }
  return pattern;
}

function matchesPattern(name, pattern) {
  const compiled = compilePattern(pattern);
  if (!compiled) return false;
  return compiled instanceof RegExp ? compiled.test(name) : compiled === name;
}

function hasJsDocTag(node, tagName) {
  try {
    return ts.getJSDocTags(node).some((tag) => tag.tagName.text === tagName);
  } catch {
    return false;
  }
}

function isInside(inner, outer) {
  for (let cur = inner; cur; cur = cur.parent) {
    if (cur === outer) return true;
  }
  return false;
}

function nearestFunction(node) {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (FN_LIKE.has(cur.kind)) return cur;
  }
  return null;
}

function unwrapExpression(expr) {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function isTypePosition(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isTypeNode(p) || ts.isTypeAliasDeclaration(p) || ts.isTypeParameterDeclaration(p)) return true;
    if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isExportSpecifier(p)) return true;
  }
  return false;
}

function isValueIdentifier(id) {
  if (isTypePosition(id)) return false;
  const p = id.parent;
  if (!p) return false;
  if (ts.isPropertyAccessExpression(p) && p.name === id) return false;
  if (ts.isPropertyAssignment(p) && p.name === id) return false;
  if ((ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isPropertySignature(p)) && p.name === id) return false;
  if (ts.isFunctionLike(p) && p.name === id) return false;
  if ((ts.isClassLike(p) || ts.isEnumDeclaration(p) || ts.isEnumMember(p)) && p.name === id) return false;
  if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isExportSpecifier(p)) return false;
  if (ts.isParameter(p) && p.name === id) return false;
  if (ts.isVariableDeclaration(p) && p.name === id) return false;
  if (ts.isBindingElement(p) && (p.name === id || p.propertyName === id)) return false;
  if (ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p) || ts.isMetaProperty(p)) return false;
  return true;
}

function moduleSpecifierText(node) {
  return ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : '';
}

function isRelativeModule(spec) {
  return spec.startsWith('./') || spec.startsWith('../');
}

function cloneViolations(violations) {
  return violations.map((v) => ({ ...v }));
}

export function verifyTsPureFp(fileList, policy, preludePath, root = process.cwd()) {
  const absFiles = fileList.map((f) => resolve(f));
  const preludeAbs = resolve(preludePath);
  const preludeText = readFileSync(preludeAbs, 'utf8');
  const preludeHash = sha256(preludeText);
  const preludeCanonical = canonicalPath(preludeAbs);

  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: true,
    allowJs: true,
    checkJs: true,
    skipLibCheck: true,
    types: [],
    lib: ['lib.es2022.d.ts'],
    jsx: ts.JsxEmit.ReactJSX,
  };

  const host = ts.createCompilerHost(options, true);
  host.resolveModuleNameLiterals = (moduleLiterals, containingFile, redirectedReference, compilerOptions) =>
    moduleLiterals.map((moduleLiteral) => {
      if (moduleLiteral.text === 'lambda-ray/pure-fp') {
        return {
          resolvedModule: {
            resolvedFileName: preludeAbs,
            extension: ts.Extension.Ts,
            isExternalLibraryImport: false,
          },
          failedLookupLocations: [],
        };
      }
      return ts.resolveModuleName(moduleLiteral.text, containingFile, compilerOptions, host);
    });

  const shellGlobals = resolve(HERE, 'pure-fp/shell-globals.d.ts');
  const rootNames = [...new Set([...absFiles, preludeAbs, shellGlobals])];
  const program = ts.createProgram(rootNames, options, host);
  const checker = program.getTypeChecker();

  const violations = [];
  const inputCanonical = new Set(absFiles.map(canonicalPath));
  const sourceMeta = new Map();
  const filesWithPureMarkers = new Set();
  let sawPureMarker = false;

  function addViolation(sf, node, rule, message) {
    const pos = node ? locOf(sf, node) : { line: 1, col: 1 };
    violations.push({
      file: normalizePath(sf.fileName),
      line: pos.line,
      col: pos.col,
      rule,
      message,
    });
  }

  function metaFor(sf) {
    const key = canonicalPath(sf.fileName);
    if (!sourceMeta.has(key)) {
      const isPrelude = key === preludeCanonical || sha256(sf.text) === preludeHash;
      const isLib = sf.isDeclarationFile || normalizePath(sf.fileName).includes('/node_modules/typescript/lib/');
      const isNodeModules = normalizePath(sf.fileName).includes('/node_modules/') && !isLib;
      const isProject = !isPrelude && !isLib && !isNodeModules && existsSync(sf.fileName);
      sourceMeta.set(key, { key, isPrelude, isLib, isNodeModules, isProject });
    }
    return sourceMeta.get(key);
  }

  const projectFiles = program.getSourceFiles().filter((sf) => metaFor(sf).isProject);

  for (const sf of projectFiles) {
    const scanMarkers = (node) => {
      if (hasJsDocTag(node, 'pureDomain')) {
        sawPureMarker = true;
        filesWithPureMarkers.add(canonicalPath(sf.fileName));
      }
      node.forEachChild(scanMarkers);
    };
    scanMarkers(sf);
  }

  const purePaths = Array.isArray(policy.purePaths) ? policy.purePaths : [];
  const mixedMode = sawPureMarker || purePaths.length > 0;

  function pathIsPure(fileName) {
    if (!purePaths.length) return false;
    const abs = normalizePath(resolve(fileName));
    const relPath = relative(resolve(root), resolve(fileName));
    const rel = relPath && !relPath.startsWith('..') ? normalizePath(relPath) : abs;
    return purePaths.some((pattern) => matchesPattern(abs, pattern) || matchesPattern(rel, pattern));
  }

  function fileIsPure(sf) {
    if (!mixedMode) return true;
    return pathIsPure(sf.fileName);
  }

  function isInPureDomain(node) {
    const sf = node.getSourceFile();
    if (!sf || !metaFor(sf).isProject) return false;
    if (fileIsPure(sf)) return true;
    for (let cur = node; cur; cur = cur.parent) {
      if (hasJsDocTag(cur, 'pureDomain')) return true;
    }
    return false;
  }

  function isPreludeSource(sf) {
    return metaFor(sf).isPrelude;
  }

  function declarationInPrelude(decl) {
    return Boolean(decl?.getSourceFile?.() && isPreludeSource(decl.getSourceFile()));
  }

  function declarationInProject(decl) {
    return Boolean(decl?.getSourceFile?.() && metaFor(decl.getSourceFile()).isProject);
  }

  function declarationInPure(decl) {
    return Boolean(decl && declarationInProject(decl) && isInPureDomain(decl));
  }

  function symbolDeclarations(sym) {
    return sym?.getDeclarations?.() ?? [];
  }

  function canonicalSymbolName(sym) {
    if (!sym) return '';
    try {
      return checker.getFullyQualifiedName(sym);
    } catch {
      return sym.getName?.() ?? '';
    }
  }

  function isPreludeType(type) {
    return symbolDeclarations(type?.symbol).some(declarationInPrelude) || symbolDeclarations(type?.aliasSymbol).some(declarationInPrelude);
  }

  function typeKey(type) {
    return type.id ?? checker.typeToString(type);
  }

  function validateType(type, node, sf, seen = new Set()) {
    const key = typeKey(type);
    if (seen.has(key)) return null;
    seen.add(key);

    if (type.flags & ts.TypeFlags.Any) {
      return { rule: 'disallowed-type', message: 'any is outside the closed pure value domain' };
    }
    if (type.flags & ts.TypeFlags.Unknown) {
      return { rule: 'disallowed-type', message: 'unknown is outside the closed pure value domain' };
    }

    if (type.isUnion?.() || type.isIntersection?.()) {
      for (const part of type.types) {
        const bad = validateType(part, node, sf, seen);
        if (bad) return bad;
      }
      return null;
    }

    const primitiveFlags =
      ts.TypeFlags.String |
      ts.TypeFlags.Number |
      ts.TypeFlags.Boolean |
      ts.TypeFlags.BigInt |
      ts.TypeFlags.StringLiteral |
      ts.TypeFlags.NumberLiteral |
      ts.TypeFlags.BooleanLiteral |
      ts.TypeFlags.BigIntLiteral |
      ts.TypeFlags.Enum |
      ts.TypeFlags.EnumLiteral |
      ts.TypeFlags.Null |
      ts.TypeFlags.Undefined |
      ts.TypeFlags.Never;
    if (type.flags & primitiveFlags) return null;

    if (type.flags & ts.TypeFlags.TypeParameter) {
      const constraint = checker.getBaseConstraintOfType(type);
      if (!constraint) {
        return { rule: 'disallowed-type', message: `unconstrained type parameter ${checker.typeToString(type)} may be instantiated with mutable data` };
      }
      return validateType(constraint, node, sf, seen);
    }

    if (checker.isArrayType(type) || checker.isTupleType(type)) {
      const isTuple = checker.isTupleType(type);
      const symbolName = type.symbol?.name ?? type.target?.symbol?.name ?? '';
      const readonlyTuple = Boolean(type.target?.readonly);
      if (isTuple && !readonlyTuple) {
        return { rule: 'disallowed-type', message: 'mutable tuple types are outside the pure value domain; use readonly tuples' };
      }
      if (!isTuple && symbolName !== 'ReadonlyArray') {
        return { rule: 'disallowed-type', message: 'mutable arrays are outside the pure value domain; use readonly arrays or Pure.Vec' };
      }
      for (const arg of checker.getTypeArguments(type)) {
        const bad = validateType(arg, node, sf, seen);
        if (bad) return bad;
      }
      return null;
    }

    const typeName = type.symbol?.name ?? type.aliasSymbol?.name ?? '';
    if (BANNED_TYPE_NAMES.has(typeName)) {
      return { rule: 'disallowed-type', message: `${typeName} is mutable, lazy, or effectful and is not a pure immutable value type` };
    }

    const callSignatures = type.getCallSignatures();
    if (callSignatures.length > 0) {
      for (const sig of callSignatures) {
        for (const param of sig.getParameters()) {
          const bad = validateType(checker.getTypeOfSymbol(param), node, sf, seen);
          if (bad) return bad;
        }
        const badReturn = validateType(checker.getReturnTypeOfSignature(sig), node, sf, seen);
        if (badReturn) return badReturn;
      }
      return null;
    }

    if (type.flags & ts.TypeFlags.Object) {
      if (typeName && typeName !== 'Vec' && symbolDeclarations(type.symbol).some((d) => d.getSourceFile().isDeclarationFile)) {
        if (!['ReadonlyArray', 'Array'].includes(typeName)) {
          return { rule: 'disallowed-type', message: `${typeName || checker.typeToString(type)} is an open host object type, not a closed pure value` };
        }
      }
      if (typeName === 'Vec' && !isPreludeType(type)) {
        return { rule: 'disallowed-type', message: 'only the trusted lambda-ray pure-fp Vec implementation is allowed' };
      }
      if (typeName === 'Vec') {
        for (const arg of checker.getTypeArguments(type)) {
          const bad = validateType(arg, node, sf, seen);
          if (bad) return bad;
        }
        return null;
      }

      const indexInfos = checker.getIndexInfosOfType(type);
      if (indexInfos.length > 0) {
        return { rule: 'disallowed-type', message: 'index signatures are open mutable dictionaries, not closed immutable values' };
      }

      for (const prop of checker.getPropertiesOfType(type)) {
        const decls = symbolDeclarations(prop);
        const readonly =
          (ts.getCheckFlags(prop) & ts.CheckFlags.Readonly) !== 0 ||
          decls.some((d) => d.modifiers?.some((m) => m.kind === K.ReadonlyKeyword));
        if (!readonly) {
          return { rule: 'no-mutable-member', message: `property '${prop.getName()}' is not readonly` };
        }
        const bad = validateType(checker.getTypeOfSymbol(prop), node, sf, seen);
        if (bad) return bad;
      }
      return null;
    }

    return { rule: 'disallowed-type', message: `${checker.typeToString(type)} is outside the closed pure value domain` };
  }

  function validateTypeAt(node, type) {
    const sf = node.getSourceFile();
    const bad = validateType(type, node, sf);
    if (bad) addViolation(sf, node, bad.rule, bad.message);
  }

  function allowedByPolicy(name, exprText) {
    const extra = Array.isArray(policy.extraAllowedCalls) ? policy.extraAllowedCalls : [];
    return extra.some((p) => matchesPattern(name, p) || matchesPattern(exprText, p));
  }

  function isAllowedExternalCanonical(name) {
    return ALLOWED_EXTERNAL_CALLS.some((re) => re.test(name));
  }

  function isAllowedExternalValue(name) {
    return ALLOWED_EXTERNAL_VALUES.some((re) => re.test(name)) || isAllowedExternalCanonical(name);
  }

  function resolvedSignatureDeclaration(call) {
    try {
      const sig = checker.getResolvedSignature(call);
      return sig?.declaration ?? null;
    } catch {
      return null;
    }
  }

  function callTargetInfo(call) {
    const decl = resolvedSignatureDeclaration(call);
    const sym = checker.getSymbolAtLocation(call.expression) ?? checker.getSymbolAtLocation(unwrapExpression(call.expression));
    const canonical = canonicalSymbolName(sym);
    const exprText = call.expression.getText(call.getSourceFile()).replace(/\s+/g, '');
    return { decl, sym, canonical, exprText };
  }

  function isAllowedCallTarget(call) {
    const target = callTargetInfo(call);
    if (target.decl) {
      if (declarationInPrelude(target.decl) || declarationInPure(target.decl)) return { allowed: true, target };
      if (declarationInProject(target.decl)) return { allowed: false, target, reason: 'shell function target is outside the pure domain' };
    }
    if (isAllowedExternalCanonical(target.canonical) || allowedByPolicy(target.canonical, target.exprText)) {
      return { allowed: true, target };
    }
    const calleeSym = target.sym;
    const decls = symbolDeclarations(calleeSym);
    if (decls.some((d) => ts.isParameter(d) && isInPureDomain(d))) {
      return { allowed: true, target };
    }
    if (!target.canonical && decls.length === 0) {
      return { allowed: false, target, reason: 'unresolved dynamic call target' };
    }
    return { allowed: false, target, reason: `${target.canonical || target.exprText} is not in the positive Library Taming allowlist` };
  }

  function isFunctionTyped(type) {
    return type.getCallSignatures().length > 0;
  }

  function callbackParametersForCall(call) {
    const sig = checker.getResolvedSignature(call);
    if (!sig) return [];
    const params = sig.getParameters();
    const result = [];
    for (let i = 0; i < params.length; i += 1) {
      if (isFunctionTyped(checker.getTypeOfSymbol(params[i]))) result.push(i);
    }
    return result;
  }

  function isMutableVariableDeclaration(decl) {
    if (!ts.isVariableDeclaration(decl)) return false;
    const list = decl.parent;
    if (!ts.isVariableDeclarationList(list)) return false;
    return (ts.getCombinedNodeFlags(list) & (ts.NodeFlags.Let | ts.NodeFlags.Var)) !== 0;
  }

  function auditCaptures(fn, boundaryNode) {
    const problems = [];
    const scan = (node) => {
      if (node !== fn && FN_LIKE.has(node.kind)) {
        return;
      }
      if (ts.isIdentifier(node) && isValueIdentifier(node)) {
        const sym = checker.getSymbolAtLocation(node);
        const decls = symbolDeclarations(sym);
        for (const decl of decls) {
          if (!isInside(decl, fn)) {
            if (isMutableVariableDeclaration(decl)) {
              problems.push({ node, message: `closure captures mutable variable '${node.text}'` });
              return;
            }
            if (ts.isVariableDeclaration(decl) && !isInPureDomain(decl) && mixedMode) {
              const type = checker.getTypeAtLocation(decl.name);
              if (validateType(type, decl, decl.getSourceFile())) {
                problems.push({ node, message: `closure captures non-immutable shell binding '${node.text}'` });
                return;
              }
            }
            if (ts.isParameter(decl) && !isInPureDomain(decl) && boundaryNode) {
              problems.push({ node, message: `closure captures opaque shell parameter '${node.text}'` });
              return;
            }
          }
        }
      }
      node.forEachChild(scan);
    };
    scan(fn);
    return problems;
  }

  function auditCallbackFunction(fn) {
    let problem = null;
    const scan = (node) => {
      if (problem) return;
      if (node !== fn && FN_LIKE.has(node.kind)) {
        problem = { node, message: 'nested unverified function value in callback' };
        return;
      }
      if (
        ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) ||
        ts.isWhileStatement(node) || ts.isDoStatement(node) ||
        ts.isTryStatement(node) || ts.isAwaitExpression(node) || ts.isYieldExpression(node) ||
        node.kind === K.ThisKeyword || ts.isDeleteExpression(node)
      ) {
        problem = { node, message: 'callback uses non-expression-oriented or effectful syntax' };
        return;
      }
      if (ts.isBinaryExpression(node) && ASSIGNMENT_OPERATORS.has(node.operatorToken.kind)) {
        problem = { node, message: 'callback mutates a binding or object' };
        return;
      }
      if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
          [K.PlusPlusToken, K.MinusMinusToken].includes(node.operator)) {
        problem = { node, message: 'callback mutates a binding with increment/decrement' };
        return;
      }
      if (ts.isCallExpression(node) && !isAllowedCallTarget(node).allowed) {
        problem = { node, message: 'callback invokes a non-tamed or impure target' };
        return;
      }
      node.forEachChild(scan);
    };
    scan(fn);
    if (problem) return problem;
    const captures = auditCaptures(fn, fn);
    return captures[0] ?? null;
  }

  function validateCallbackArgument(call, index, boundary) {
    const arg = call.arguments[index];
    if (!arg) return;
    const sf = call.getSourceFile();
    const expr = unwrapExpression(arg);
    if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
      if (!boundary && isInPureDomain(expr)) return;
      const bad = auditCallbackFunction(expr);
      if (bad) {
        const posNode = boundary ? arg : bad.node;
        addViolation(sf, posNode, 'impure-delegate-arg', `higher-order callback is not closed-over pure: ${bad.message}`);
      }
      return;
    }
    if (ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr)) {
      const sym = checker.getSymbolAtLocation(expr);
      const canonical = canonicalSymbolName(sym);
      if (isAllowedExternalCanonical(canonical)) return;
      const decls = symbolDeclarations(sym);
      if (decls.some((d) => declarationInPrelude(d) || declarationInPure(d))) return;
      addViolation(sf, arg, 'impure-delegate-arg', 'higher-order argument must be a verified pure function or a pure closed callback literal');
      return;
    }
    addViolation(sf, arg, 'impure-delegate-arg', 'higher-order argument must be a function literal or verified pure function reference');
  }

  function checkHigherOrderArguments(call, boundary) {
    const target = callTargetInfo(call);
    const pureTarget = target.decl && (declarationInPrelude(target.decl) || declarationInPure(target.decl));
    if (!pureTarget && boundary) return false;
    if (boundary) {
      for (const arg of call.arguments) {
        const expr = unwrapExpression(arg);
        const transientLiteral = ts.isArrayLiteralExpression(expr) || ts.isObjectLiteralExpression(expr);
        const callbackLiteral = ts.isArrowFunction(expr) || ts.isFunctionExpression(expr);
        if (!transientLiteral && !callbackLiteral) {
          validateTypeAt(arg, checker.getTypeAtLocation(arg));
        }
      }
    }
    const callbackIndexes = callbackParametersForCall(call);
    if (!callbackIndexes.length) return true;
    for (const index of callbackIndexes) validateCallbackArgument(call, index, boundary);
    return true;
  }

  function checkCall(node) {
    const verdict = isAllowedCallTarget(node);
    if (!verdict.allowed) {
      addViolation(node.getSourceFile(), node, 'disallowed-call', verdict.reason ?? 'call target is outside the positive pure allowlist');
      return;
    }
    for (const typeArg of node.typeArguments ?? []) {
      validateTypeAt(typeArg, checker.getTypeAtLocation(typeArg));
    }
    checkHigherOrderArguments(node, false);
  }

  function checkExternalValueAccess(node) {
    if (ts.isCallExpression(node.parent) && node.parent.expression === node) return;
    if (ts.isNewExpression(node.parent) && node.parent.expression === node) return;
    if (!ts.isIdentifier(node) && !ts.isPropertyAccessExpression(node)) return;
    if (ts.isIdentifier(node) && !isValueIdentifier(node)) return;
    if (ts.isIdentifier(node) && ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node) return;

    const text = node.getText(node.getSourceFile()).replace(/\s+/g, '');
    if (/^(process|globalThis|performance|Reflect|Proxy)(\.|$)/.test(text)) {
      addViolation(node.getSourceFile(), node, 'impure-read', `${text} is ambient host state or a non-tamed external value`);
      return;
    }

    const sym = checker.getSymbolAtLocation(node);
    const decls = symbolDeclarations(sym);
    if (decls.some((d) => declarationInProject(d) || declarationInPrelude(d))) return;
    const canonical = canonicalSymbolName(sym);
    const externalName = canonical || text;
    if (isAllowedExternalValue(externalName) || allowedByPolicy(externalName, node.getText(node.getSourceFile()))) return;
    if (/^(Math|Number|NumberConstructor|String|StringConstructor|Object|Array|globalThis|process|console|Date|performance|Reflect|Proxy)(\.|$)/.test(externalName)) {
      addViolation(node.getSourceFile(), node, 'impure-read', `${externalName} is ambient host state or a non-tamed external value`);
    }
  }

  function functionReturnType(fn) {
    const sig = checker.getSignatureFromDeclaration(fn);
    return sig ? checker.getReturnTypeOfSignature(sig) : null;
  }

  function checkFunctionLike(node) {
    if (node.modifiers?.some((m) => m.kind === K.AsyncKeyword) || node.asteriskToken) {
      addViolation(node.getSourceFile(), node, 'no-suspends', 'async functions and generators are outside the strict expression-oriented pure subset');
    }
    for (const param of node.parameters ?? []) {
      validateTypeAt(param.name, checker.getTypeAtLocation(param.name));
    }
    const returnType = functionReturnType(node);
    if (returnType) {
      if (returnType.flags & ts.TypeFlags.Void) {
        addViolation(node.getSourceFile(), node, 'no-void', 'pure-domain functions must return a value');
      } else {
        validateTypeAt(node, returnType);
      }
    }
    if (node.type) validateTypeAt(node.type, checker.getTypeFromTypeNode(node.type));
  }

  function switchCaseKey(expr) {
    const type = checker.getTypeAtLocation(expr);
    if ('value' in type) return String(type.value);
    if (ts.isStringLiteral(expr) || ts.isNumericLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
    if (ts.isPropertyAccessExpression(expr) || ts.isIdentifier(expr)) return expr.getText(expr.getSourceFile()).split('.').pop();
    return expr.getText(expr.getSourceFile());
  }

  function literalUnionMembers(type) {
    if (!type.isUnion?.()) return [];
    const out = [];
    for (const part of type.types) {
      if ('value' in part) out.push(String(part.value));
      else if (part.flags & ts.TypeFlags.BooleanLiteral) out.push(part.intrinsicName === 'true' ? 'true' : 'false');
      else return [];
    }
    return out;
  }

  function clauseHasNeverAssertion(clause) {
    let found = false;
    const scan = (node) => {
      if (found) return;
      if (node !== clause && FN_LIKE.has(node.kind)) return;
      if (
        (ts.isVariableDeclaration(node) && node.initializer && node.type?.kind === K.NeverKeyword) ||
        (ts.isSatisfiesExpression(node) && node.type.kind === K.NeverKeyword)
      ) {
        found = true;
        return;
      }
      node.forEachChild(scan);
    };
    scan(clause);
    return found;
  }

  function checkSwitch(node) {
    const exprType = checker.getTypeAtLocation(node.expression);
    const required = literalUnionMembers(exprType);
    if (required.length < 2) return;
    const seen = new Set();
    let hasDefault = false;
    let defaultHasNeverCheck = false;
    for (const clause of node.caseBlock.clauses) {
      if (ts.isCaseClause(clause)) {
        seen.add(switchCaseKey(clause.expression));
      } else {
        hasDefault = true;
        defaultHasNeverCheck = clauseHasNeverAssertion(clause);
      }
    }
    const missing = required.filter((x) => !seen.has(x));
    if (missing.length > 0 && !(hasDefault && defaultHasNeverCheck)) {
      addViolation(node.getSourceFile(), node, 'non-exhaustive-switch', `switch does not exhaustively cover closed sum type cases: ${missing.join(', ')}`);
    }
  }

  function computeMetrics(fn) {
    const sf = fn.getSourceFile();
    const start = sf.getLineAndCharacterOfPosition(fn.getStart(sf)).line + 1;
    const endNode = fn.body ?? fn;
    const end = sf.getLineAndCharacterOfPosition(endNode.getEnd()).line + 1;
    let branches = 0;
    let maxNesting = 0;
    const walk = (node, depth) => {
      if (node !== fn && FN_LIKE.has(node.kind)) return;
      let nextDepth = depth;
      if (
        ts.isIfStatement(node) || ts.isSwitchStatement(node) || ts.isForStatement(node) ||
        ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isWhileStatement(node) ||
        ts.isDoStatement(node) || ts.isTryStatement(node)
      ) {
        nextDepth = depth + 1;
        maxNesting = Math.max(maxNesting, nextDepth);
      }
      if (ts.isIfStatement(node) || ts.isCaseClause(node) || ts.isConditionalExpression(node)) branches += 1;
      node.forEachChild((child) => walk(child, nextDepth));
    };
    if (fn.body) walk(fn.body, 0);
    return { lines: end - start + 1, branches, maxNesting };
  }

  function checkMetrics(fn) {
    const metrics = computeMetrics(fn);
    const sf = fn.getSourceFile();
    if (policy.maxFunctionLines && metrics.lines > policy.maxFunctionLines) {
      addViolation(sf, fn, 'max-function-lines', `function has ${metrics.lines} lines (limit ${policy.maxFunctionLines})`);
    }
    if (policy.maxBranches && metrics.branches > policy.maxBranches) {
      addViolation(sf, fn, 'max-branches', `function has ${metrics.branches} branches (limit ${policy.maxBranches})`);
    }
    if (policy.maxNesting && metrics.maxNesting > policy.maxNesting) {
      addViolation(sf, fn, 'max-nesting', `function nesting depth is ${metrics.maxNesting} (limit ${policy.maxNesting})`);
    }
  }

  function checkNode(node) {
    const sf = node.getSourceFile();

    if (ts.isImportDeclaration(node)) {
      const spec = moduleSpecifierText(node);
      if (spec !== 'lambda-ray/pure-fp' && !isRelativeModule(spec)) {
        addViolation(sf, node, 'disallowed-import', `external module '${spec}' is not part of the closed pure dependency graph`);
      }
      return;
    }

    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      addViolation(sf, node, 'no-classes', 'classes and open object-oriented dispatch are not closed immutable ADTs');
    }
    if (ts.isInterfaceDeclaration(node)) {
      addViolation(sf, node, 'no-interfaces', 'interfaces are open structural abstractions; use closed discriminated union data types');
    }
    if (
      ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) ||
      ts.isWhileStatement(node) || ts.isDoStatement(node)
    ) {
      addViolation(sf, node, 'no-loops', 'loops are forbidden in the pure domain; use Pure.loop/Pure.unfold or combinators');
    }
    if (ts.isTryStatement(node) || ts.isCatchClause?.(node)) {
      addViolation(sf, node, 'no-catch', 'try/catch control flow is forbidden in the pure domain');
    }
    if (ts.isAwaitExpression(node) || ts.isYieldExpression(node)) {
      addViolation(sf, node, 'no-suspends', 'async/await and yield are forbidden in the pure domain');
    }
    if (ts.isWithStatement(node)) {
      addViolation(sf, node, 'no-eval', 'with/eval dynamic scope is forbidden');
    }
    if (node.kind === K.ThisKeyword) {
      addViolation(sf, node, 'no-this', 'this-based object-oriented behavior is forbidden in the pure domain');
    }
    if (ts.isDeleteExpression(node)) {
      addViolation(sf, node, 'no-mutation', 'delete mutates object shape');
    }
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        [K.PlusPlusToken, K.MinusMinusToken].includes(node.operator)) {
      addViolation(sf, node, 'no-mutation', 'increment/decrement is a mutation');
    }
    if (ts.isBinaryExpression(node) && ASSIGNMENT_OPERATORS.has(node.operatorToken.kind)) {
      addViolation(sf, node, 'no-mutation', 'assignment and compound assignment are forbidden in the pure domain');
    }
    if (ts.isExpressionStatement(node)) {
      const isDirective = ts.isStringLiteral(node.expression) && ts.isSourceFile(node.parent);
      if (!isDirective) {
        addViolation(sf, node, 'no-discarded-expression', 'expression statements discard results; use single-assignment bindings or return values');
      }
    }
    if (ts.isVariableDeclarationList(node)) {
      const flags = ts.getCombinedNodeFlags(node);
      if ((flags & (ts.NodeFlags.Let | ts.NodeFlags.Var)) !== 0) {
        const moduleLevel = !nearestFunction(node);
        addViolation(sf, node, moduleLevel ? 'no-mutable-static' : 'no-mutation', moduleLevel
          ? 'module-level mutable state is ambient state'
          : 'pure-domain local bindings must be const single-assignment bindings');
      }
    }
    if (ts.isVariableDeclaration(node)) {
      validateTypeAt(node.name, checker.getTypeAtLocation(node.name));
    }
    if (ts.isTypeAliasDeclaration(node)) {
      validateTypeAt(node.name, checker.getTypeFromTypeNode(node.type));
    }
    if (ts.isPropertySignature(node) || ts.isPropertyDeclaration(node)) {
      const readonly = node.modifiers?.some((m) => m.kind === K.ReadonlyKeyword);
      if (!readonly) {
        addViolation(sf, node, 'no-mutable-member', `property '${node.name.getText(sf)}' is not readonly`);
      }
    }
    if (node.kind === K.AnyKeyword || node.kind === K.UnknownKeyword) {
      addViolation(sf, node, 'disallowed-type', `${node.kind === K.AnyKeyword ? 'any' : 'unknown'} escapes the closed pure value domain`);
    }
    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
      const isConstAssertion = ts.isAsExpression(node) && node.type.getText(sf) === 'const';
      if (!isConstAssertion) {
        addViolation(sf, node, 'disallowed-type', 'type assertions can launder mutable or impure values; only as const is allowed');
      }
    }
    if (ts.isNewExpression(node)) {
      const callee = node.expression.getText(sf);
      const inThrow = ts.isThrowStatement(node.parent) ||
        (ts.isParenthesizedExpression(node.parent) && ts.isThrowStatement(node.parent.parent));
      if (!(inThrow && /(^|\.)Error$/.test(callee))) {
        addViolation(sf, node, 'no-classes', 'new constructs object-oriented/class instances; construct immutable literal ADT values instead');
      }
    }
    if (ts.isCallExpression(node)) {
      checkCall(node);
    }
    if (ts.isSwitchStatement(node)) {
      checkSwitch(node);
    }
    if (FN_LIKE.has(node.kind)) {
      checkFunctionLike(node);
      checkMetrics(node);
    }
    if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
      checkExternalValueAccess(node);
    }
    if (ts.isTemplateExpression(node)) {
      for (const span of node.templateSpans) {
        const type = checker.getTypeAtLocation(span.expression);
        const scalar = type.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.EnumLike);
        if (!scalar) {
          addViolation(sf, span.expression, 'disallowed-call', 'string interpolation of non-scalar values invokes user-defined or host conversion behavior');
        }
      }
    }
  }

  function scanPureNode(node) {
    if (isInPureDomain(node)) checkNode(node);
    node.forEachChild(scanPureNode);
  }

  for (const sf of projectFiles) {
    scanPureNode(sf);
  }

  for (const sf of projectFiles) {
    if (!fileIsPure(sf) && !mixedMode) continue;
    const fullText = sf.text;
    if (fullText.includes('@ts-ignore') || fullText.includes('@ts-expect-error')) {
      const idx = Math.max(fullText.indexOf('@ts-ignore'), fullText.indexOf('@ts-expect-error'));
      const pos = sf.getLineAndCharacterOfPosition(idx);
      violations.push({
        file: normalizePath(sf.fileName),
        line: pos.line + 1,
        col: pos.character + 1,
        rule: 'no-pragma-suppress',
        message: 'TypeScript suppression comments are forbidden in the closed pure gate',
      });
    }
    if (policy.noComments && (fileIsPure(sf) || filesWithPureMarkers.has(canonicalPath(sf.fileName)))) {
      let pureRanges = null;
      if (!fileIsPure(sf)) {
        pureRanges = [];
        const collectPureRanges = (node) => {
          if (hasJsDocTag(node, 'pureDomain')) {
            pureRanges.push([node.getStart(sf), node.getEnd()]);
          }
          node.forEachChild(collectPureRanges);
        };
        collectPureRanges(sf);
      }
      const scanner = ts.createScanner(sf.languageVersion, false, sf.languageVariant, fullText);
      let offending = null;
      for (let token = scanner.scan(); token !== K.EndOfFileToken && !offending; token = scanner.scan()) {
        if (token === K.SingleLineCommentTrivia || token === K.MultiLineCommentTrivia) {
          const text = scanner.getTokenText();
          if (text.includes('@pureDomain')) continue;
          const start = scanner.getTokenStart();
          if (pureRanges && !pureRanges.some(([rangeStart, rangeEnd]) => start >= rangeStart && start <= rangeEnd)) continue;
          offending = { index: start, text };
        }
      }
      if (offending) {
        const pos = sf.getLineAndCharacterOfPosition(offending.index);
        violations.push({
          file: normalizePath(sf.fileName),
          line: pos.line + 1,
          col: pos.character + 1,
          rule: 'no-comments',
          message: 'comments are disabled by policy in pure files',
        });
      }
    }
  }

  const diagnostics = [
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics(),
  ];
  for (const diagnostic of diagnostics) {
    if (!diagnostic.file || diagnostic.category !== ts.DiagnosticCategory.Error) continue;
    const sf = diagnostic.file;
    if (!projectFiles.includes(sf)) continue;
    if (mixedMode && !fileIsPure(sf) && !filesWithPureMarkers.has(canonicalPath(sf.fileName))) continue;
    const start = diagnostic.start ?? 0;
    const pos = sf.getLineAndCharacterOfPosition(start);
    violations.push({
      file: normalizePath(sf.fileName),
      line: pos.line + 1,
      col: pos.character + 1,
      rule: 'compile-error',
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '),
    });
  }

  if (mixedMode) {
    const scanShellCalls = (node) => {
      if (ts.isCallExpression(node) && !isInPureDomain(node)) {
        checkHigherOrderArguments(node, true);
      }
      node.forEachChild(scanShellCalls);
    };
    for (const sf of projectFiles) scanShellCalls(sf);
  }

  const dedup = new Map();
  for (const v of violations) {
    dedup.set(`${v.file}:${v.line}:${v.col}:${v.rule}:${v.message}`, v);
  }
  return { violations: [...dedup.values()] };
}

export const TS_PURE_FP_EXTENSIONS = TS_EXTENSIONS;
export const __privateForTests = { cloneViolations };
