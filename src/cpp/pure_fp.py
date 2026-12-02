import json
import re
import sys
from pathlib import Path

from clang import cindex

CPP_EXTENSIONS = {'.cpp', '.cc', '.cxx', '.hpp', '.hh', '.h', '.hxx'}
PURE_MARKER = 'lambda-ray:pure-domain'

LOOP_KINDS = {'FOR_STMT', 'WHILE_STMT', 'DO_STMT', 'CXX_FOR_RANGE_STMT'}
FUNCTION_KINDS = {'FUNCTION_DECL', 'CXX_METHOD', 'CONSTRUCTOR', 'DESTRUCTOR', 'FUNCTION_TEMPLATE'}
EXPRESSION_KINDS = {
    'CALL_EXPR', 'BINARY_OPERATOR', 'UNARY_OPERATOR', 'COMPOUND_ASSIGNMENT_OPERATOR',
    'CONDITIONAL_OPERATOR', 'CXX_NEW_EXPR', 'CXX_DELETE_EXPR', 'CXX_THROW_EXPR',
}
BANNED_TYPE_RE = re.compile(
    r'(^|::)(vector|map|set|unordered_map|unordered_set|deque|list|unique_ptr|shared_ptr|weak_ptr|mutex|thread|atomic|optional)\b'
)
BANNED_CALL_RE = re.compile(
    r'(printf|scanf|puts|putchar|fopen|fclose|fread|fwrite|cout|cin|cerr|clog|exit|abort|system|getenv|rand|srand|time|clock|sleep|thread|mutex|filesystem|fstream|iostream)',
    re.IGNORECASE,
)
PRELUDE_FUNCTIONS = {
    'continue_step', 'done_step', 'emit_step', 'stop_step', 'pure_loop', 'pure_unfold',
    'pure_map', 'pure_filter', 'pure_fold', 'pure_range', 'append', 'size', 'at', 'get',
}
PRELUDE_HOFS = {
    'pure_loop': 1,
    'pure_unfold': 1,
    'pure_map': 1,
    'pure_filter': 1,
    'pure_fold': 2,
}


def norm_path(path):
    return str(Path(path).resolve()).replace('\\', '/')


def loc_file(cursor):
    try:
        file = cursor.location.file
        return norm_path(str(file)) if file is not None else None
    except Exception:
        return None


def visible_in_unit(cursor, unit):
    return cursor.kind.name == 'TRANSLATION_UNIT' or loc_file(cursor) == unit.key


def last_name(name):
    return (name or '').split('::')[-1]


def type_text(cursor):
    return (cursor.type.spelling or '').replace('  ', ' ')


def is_nonconst_reference(text):
    return '&' in text and not re.search(r'\bconst\b', text)


def is_function_pointer_type(tp):
    try:
        if tp.get_pointee().kind == cindex.TypeKind.FUNCTIONPROTO:
            return True
    except Exception:
        pass
    try:
        return '(*)' in tp.get_canonical().spelling.replace(' ', '')
    except Exception:
        return False


def token_text(cursor):
    try:
        return [t.spelling for t in cursor.get_tokens()]
    except Exception:
        return []


class Unit:
    def __init__(self, path, policy):
        self.path = Path(path).resolve()
        self.key = norm_path(self.path)
        self.name = self.path.name
        self.src = self.path.read_text(encoding='utf-8')
        self.lines = self.src.splitlines()
        self.marker_lines = {
            i + 1 for i, line in enumerate(self.lines) if PURE_MARKER in line
        }
        self.policy = policy
        self.tu = None
        self.use_nostdinc = False

    def file_configured_pure(self):
        key = self.key.lower()
        for pat in self.policy.get('purePaths', []) or []:
            p = str(pat).replace('\\', '/').lower()
            if p == key or p == self.name.lower() or key.endswith('/' + p):
                return True
            if p.endswith('/*') and key.startswith(p[:-1]):
                return True
        return False

    def marked(self, cursor):
        line = cursor.location.line
        return any(0 <= line - marker <= 1 for marker in self.marker_lines)


def cursor_namespaces(cursor):
    names = []
    parent = cursor.lexical_parent
    depth = 0
    while parent is not None and depth < 30:
        if parent.kind.name == 'NAMESPACE' and parent.spelling:
            names.append(parent.spelling)
        parent = parent.lexical_parent
        depth += 1
    return names


class Analyzer:
    def __init__(self, units, policy, prelude_path):
        self.units = units
        self.policy = policy
        self.prelude_path = norm_path(prelude_path)
        self.violations = []
        self.enums = {}
        self.functions = {}
        self.pure_functions = set()
        self.verified_shell_functions = set()
        self.mutable_globals = set()
        self.hof_callbacks = {}
        self.pure_functions_per_file = {}
        self.all_pure = not any(u.marker_lines for u in units) and not policy.get('purePaths') and not policy.get('pureNamespaces')

    def add(self, unit, cursor_or_line, col, rule, message):
        if isinstance(cursor_or_line, int):
            line, column = cursor_or_line, col
        else:
            line, column = cursor_or_line.location.line, cursor_or_line.location.column
        item = {
            'file': unit.key,
            'line': max(1, line or 1),
            'col': max(1, column or 1),
            'rule': rule,
            'message': message,
        }
        if item not in self.violations:
            self.violations.append(item)

    def namespace_is_pure(self, cursor):
        configured = set(self.policy.get('pureNamespaces') or [])
        return any(ns in configured for ns in cursor_namespaces(cursor))

    def decl_is_pure(self, unit, cursor, inherited=False):
        return bool(
            inherited
            or self.all_pure
            or unit.file_configured_pure()
            or unit.marked(cursor)
            or self.namespace_is_pure(cursor)
        )

    def precheck_system_includes(self):
        for unit in self.units:
            if not (self.all_pure or unit.file_configured_pure()):
                continue
            has_system_include = False
            for idx, line in enumerate(unit.lines, 1):
                match = re.match(r'\s*#\s*include\s*([<"])([^>"]+)[>"]', line)
                if match and match.group(1) == '<':
                    has_system_include = True
                    self.add(unit, idx, 1, 'disallowed-import', f"system include '{match.group(2)}' is outside the closed pure dependency graph")
            if not has_system_include:
                continue
            unit.use_nostdinc = True
            for idx, line in enumerate(unit.lines, 1):
                if re.search(r'\b(?:std::)?(?:vector|map|set|unordered_map|unordered_set|deque|list)\s*<', line):
                    self.add(unit, idx, 1, 'disallowed-type', 'mutable standard-library container type is outside the closed pure subset')

    def parse(self):
        index = cindex.Index.create()
        include_args = []
        for unit in self.units:
            include_args.extend(['-I', str(unit.path.parent)])
        include_args.extend(['-I', str(Path(self.prelude_path).parent)])
        for unit in self.units:
            args = ['-std=c++20', '-fparse-all-comments', *include_args]
            if unit.use_nostdinc:
                args.append('-nostdinc')
            unit.tu = index.parse(str(unit.path), args=args, options=cindex.TranslationUnit.PARSE_DETAILED_PROCESSING_RECORD)
            for diag in unit.tu.diagnostics:
                if diag.severity >= 3:
                    try:
                        file = norm_path(diag.location.file) if diag.location.file is not None else unit.key
                        line = diag.location.line or 1
                        col = diag.location.column or 1
                    except Exception:
                        file, line, col = unit.key, 1, 1
                    item = {
                        'file': file,
                        'line': line,
                        'col': col,
                        'rule': 'compile-error',
                        'message': diag.spelling,
                    }
                    if item not in self.violations:
                        self.violations.append(item)

    def collect(self):
        for unit in self.units:
            self.collect_from(unit.tu.cursor, unit)
        for unit in self.units:
            self.verify_shell_functions_in(unit.tu.cursor, unit)

    def callback_param_indices(self, cursor):
        params = [c for c in cursor.get_children() if c.kind.name == 'PARM_DECL']
        indices = set()
        for index, param in enumerate(params):
            if is_function_pointer_type(param.type):
                indices.add(index)

        def uses_as_call(node, name):
            if node.kind.name in {'CALL_EXPR', 'CXX_OPERATOR_CALL'} and node.spelling == name:
                return True
            return any(uses_as_call(child, name) for child in node.get_children())

        for index, param in enumerate(params):
            if index in indices or not param.spelling:
                continue
            canonical = param.type.get_canonical().spelling
            if canonical.startswith('type-parameter-') and uses_as_call(cursor, param.spelling):
                indices.add(index)
        return sorted(indices)

    def collect_from(self, cursor, unit, inherited=False):
        if not visible_in_unit(cursor, unit):
            return
        pure = self.decl_is_pure(unit, cursor, inherited)
        kind = cursor.kind.name
        if kind == 'ENUM_DECL':
            constants = {c.spelling for c in cursor.get_children() if c.kind.name == 'ENUM_CONSTANT_DECL'}
            if cursor.spelling and constants:
                self.enums[cursor.spelling] = constants
        if kind in FUNCTION_KINDS and cursor.spelling:
            name = cursor.spelling
            self.functions.setdefault(name, []).append((cursor, unit, pure))
            if pure:
                self.pure_functions.add(name)
                indices = self.callback_param_indices(cursor)
                if indices:
                    self.hof_callbacks[name] = indices
        if kind == 'VAR_DECL':
            parent_kind = cursor.lexical_parent.kind.name if cursor.lexical_parent else ''
            if parent_kind not in FUNCTION_KINDS and not cursor.type.is_const_qualified():
                self.mutable_globals.add(cursor.spelling)
        for child in cursor.get_children():
            self.collect_from(child, unit, pure)

    def verify_shell_functions_in(self, cursor, unit, inherited=False):
        if not visible_in_unit(cursor, unit):
            return
        pure = self.decl_is_pure(unit, cursor, inherited)
        if cursor.kind.name in FUNCTION_KINDS and cursor.spelling and not pure:
            body = next((c for c in cursor.get_children() if c.kind.name == 'COMPOUND_STMT'), None)
            if body is not None:
                before = len(self.violations)
                self.walk(body, unit, True, True, 'COMPOUND_STMT')
                impure = len(self.violations) > before
                del self.violations[before:]
                if not impure:
                    self.verified_shell_functions.add(cursor.spelling)
        for child in cursor.get_children():
            self.verify_shell_functions_in(child, unit, pure)

    def analyze(self):
        self.precheck_system_includes()
        self.parse()
        self.collect()
        for unit in self.units:
            self.check_includes(unit)
            self.check_comments(unit)
            self.walk(unit.tu.cursor, unit, unit.file_configured_pure() or self.all_pure, False, None)
        function_limit = self.policy.get('maxFunctionsPerFile')
        if function_limit:
            for unit in self.units:
                count = self.pure_functions_per_file.get(unit.key, 0)
                if count > function_limit:
                    self.add(unit, 1, 1, 'max-functions-per-file', f'file has {count} pure-domain functions (limit {function_limit})')
        self.violations.sort(key=lambda v: (v['file'], v['line'], v['col'], v['rule'], v['message']))
        return self.violations

    def check_includes(self, unit):
        if not (self.all_pure or unit.file_configured_pure()):
            return
        for idx, line in enumerate(unit.lines, 1):
            match = re.match(r'\s*#\s*include\s*([<"])([^>"]+)[>"]', line)
            if not match:
                continue
            bracket, include = match.groups()
            if bracket == '<':
                self.add(unit, idx, 1, 'disallowed-import', f"system include '{include}' is outside the closed pure dependency graph")

    def check_comments(self, unit):
        if not self.policy.get('noComments'):
            return
        if not (self.all_pure or unit.file_configured_pure()):
            return
        try:
            tokens = unit.tu.get_tokens(extent=unit.tu.cursor.extent)
        except Exception:
            return
        for token in tokens:
            if token.kind != cindex.TokenKind.COMMENT or PURE_MARKER in token.spelling:
                continue
            try:
                file = norm_path(str(token.location.file)) if token.location.file is not None else unit.key
            except Exception:
                file = unit.key
            if file == unit.key:
                self.add(unit, token.location.line, token.location.column, 'no-comments', 'comments are disabled by policy in pure files')
                return

    def walk(self, cursor, unit, pure_context, inside_function, parent_kind):
        if not visible_in_unit(cursor, unit):
            return
        kind = cursor.kind.name
        pure = self.decl_is_pure(unit, cursor, pure_context)
        if kind in FUNCTION_KINDS:
            if pure:
                self.check_function_signature(cursor, unit)
                for child in cursor.get_children():
                    self.walk(child, unit, True, True, kind)
            else:
                mutable_names = self.collect_mutable_locals(cursor)
                for child in cursor.get_children():
                    self.walk_shell(child, unit, mutable_names)
            return

        if pure:
            self.check_pure_node(cursor, unit, inside_function, parent_kind)
            for child in cursor.get_children():
                self.walk(child, unit, True, inside_function, kind)
        else:
            for child in cursor.get_children():
                self.walk(child, unit, False, inside_function, kind)

    def collect_mutable_locals(self, fn):
        names = set()
        def visit(c):
            if c.kind.name == 'VAR_DECL' and not c.type.is_const_qualified() and c.spelling:
                names.add(c.spelling)
            for ch in c.get_children():
                visit(ch)
        visit(fn)
        return names

    def check_function_metrics(self, cursor, unit):
        try:
            lines = cursor.extent.end.line - cursor.extent.start.line + 1
        except Exception:
            lines = 1
        limit = self.policy.get('maxFunctionLines')
        if limit and lines > limit:
            self.add(unit, cursor, 0, 'max-function-lines', f'function has {lines} lines (limit {limit})')

        branches = 0
        max_nesting = 0
        nesting_kinds = LOOP_KINDS | {'IF_STMT', 'SWITCH_STMT', 'CXX_TRY_STMT'}

        def visit(node, depth):
            nonlocal branches, max_nesting
            if node is not cursor and node.kind.name == 'LAMBDA_EXPR':
                return
            next_depth = depth
            if node.kind.name in nesting_kinds:
                next_depth = depth + 1
                max_nesting = max(max_nesting, next_depth)
            if node.kind.name in {'IF_STMT', 'CASE_STMT', 'CONDITIONAL_OPERATOR'}:
                branches += 1
            for child in node.get_children():
                visit(child, next_depth)

        visit(cursor, 0)
        branch_limit = self.policy.get('maxBranches')
        if branch_limit and branches > branch_limit:
            self.add(unit, cursor, 0, 'max-branches', f'function has {branches} branches (limit {branch_limit})')
        nesting_limit = self.policy.get('maxNesting')
        if nesting_limit and max_nesting > nesting_limit:
            self.add(unit, cursor, 0, 'max-nesting', f'function nesting depth is {max_nesting} (limit {nesting_limit})')

    def check_function_signature(self, cursor, unit):
        self.pure_functions_per_file[unit.key] = self.pure_functions_per_file.get(unit.key, 0) + 1
        result_type = cursor.result_type.spelling if hasattr(cursor, 'result_type') else ''
        if result_type == 'void':
            self.add(unit, cursor, 0, 'no-void', 'pure-domain functions must return a value')
        elif '*' in result_type or '&' in result_type:
            self.add(unit, cursor, 0, 'disallowed-type', f"reference/pointer return type '{result_type}' is outside the closed pure value domain")
        elif BANNED_TYPE_RE.search(result_type):
            self.add(unit, cursor, 0, 'disallowed-type', f"mutable or uncertain return type '{result_type}'")
        self.check_function_metrics(cursor, unit)
        for child in cursor.get_children():
            if child.kind.name == 'PARM_DECL':
                text = type_text(child)
                if '*' in text:
                    if not is_function_pointer_type(child.type):
                        self.add(unit, child, 0, 'disallowed-type', f"pointer parameter type '{text}' is outside the closed pure subset")
                elif is_nonconst_reference(text):
                    self.add(unit, child, 0, 'no-ref-mutation', f"non-const reference parameter type '{text}' allows mutation")
                elif BANNED_TYPE_RE.search(text):
                    self.add(unit, child, 0, 'disallowed-type', f"mutable or uncertain parameter type '{text}'")
        if cursor.kind.name == 'CXX_METHOD':
            try:
                if cursor.is_virtual_method():
                    self.add(unit, cursor, 0, 'no-polymorphism', 'virtual methods are open polymorphic dispatch')
                if not cursor.is_const_method() and not cursor.is_static_method():
                    self.add(unit, cursor, 0, 'no-mutable-member', 'non-const member functions may mutate object state')
            except Exception:
                pass

    def check_pure_node(self, cursor, unit, inside_function, parent_kind):
        kind = cursor.kind.name
        if kind == 'CLASS_DECL':
            self.add(unit, cursor, 0, 'no-classes', 'class types are outside the closed ADT subset; use const-field structs')
        if kind == 'CLASS_TEMPLATE':
            self.add(unit, cursor, 0, 'unsupported-template', 'user-defined templates are outside the semantically closed subset')
        if kind == 'CXX_BASE_SPECIFIER':
            self.add(unit, cursor, 0, 'open-inheritance', 'inheritance creates open extensibility and is forbidden')
        if kind == 'FIELD_DECL':
            text = type_text(cursor)
            if '*' in text or '&' in text:
                self.add(unit, cursor, 0, 'disallowed-type', f"reference/pointer field type '{text}' cannot be proven deeply immutable")
            elif BANNED_TYPE_RE.search(text):
                self.add(unit, cursor, 0, 'disallowed-type', f"mutable container field type '{text}'")
            elif not cursor.type.is_const_qualified():
                self.add(unit, cursor, 0, 'no-mutable-member', f"field '{cursor.spelling}' must be const for deep immutability")
        if kind == 'VAR_DECL':
            text = type_text(cursor)
            tokens = token_text(cursor)
            parent_kind = cursor.lexical_parent.kind.name if cursor.lexical_parent else ''
            if (not inside_function or 'static' in tokens) and not cursor.type.is_const_qualified():
                self.add(unit, cursor, 0, 'no-mutable-static', 'mutable global/static state is forbidden')
            if '*' in text:
                self.add(unit, cursor, 0, 'disallowed-type', f"pointer type '{text}' is outside the closed pure subset")
            elif is_nonconst_reference(text):
                self.add(unit, cursor, 0, 'no-ref-mutation', f"non-const reference type '{text}' allows mutation")
            elif BANNED_TYPE_RE.search(text):
                self.add(unit, cursor, 0, 'disallowed-type', f"mutable container type '{text}'")
        if kind in LOOP_KINDS:
            self.add(unit, cursor, 0, 'no-loops', 'imperative loops are forbidden; use purefp::pure_loop/unfold/collection combinators')
        if kind == 'COMPOUND_ASSIGNMENT_OPERATOR':
            self.add(unit, cursor, 0, 'no-mutation', 'compound assignment mutates local state')
        if kind == 'BINARY_OPERATOR':
            tokens = token_text(cursor)
            if '=' in tokens:
                self.add(unit, cursor, 0, 'no-mutation', 'assignment/re-assignment is forbidden; use single-assignment values')
        if kind == 'UNARY_OPERATOR':
            tokens = token_text(cursor)
            if '++' in tokens or '--' in tokens:
                self.add(unit, cursor, 0, 'no-mutation', 'increment/decrement mutation is forbidden')
        if parent_kind == 'COMPOUND_STMT' and kind in EXPRESSION_KINDS:
            self.add(unit, cursor, 0, 'no-discarded-expression', 'expression statements discard values; bind or return the result')
        if kind == 'CXX_TRY_STMT':
            self.add(unit, cursor, 0, 'no-catch', 'exceptions break expression-oriented totality boundaries')
        if kind == 'CXX_THROW_EXPR' and self.policy.get('noThrows'):
            self.add(unit, cursor, 0, 'no-throws', 'throws are disabled by policy')
        if kind == 'GOTO_STMT':
            self.add(unit, cursor, 0, 'no-goto', 'goto is forbidden')
        if kind in {'CXX_NEW_EXPR', 'CXX_DELETE_EXPR'}:
            self.add(unit, cursor, 0, 'disallowed-call', 'manual memory management is outside the pure value subset')
        if kind == 'CXX_CONST_CAST_EXPR':
            self.add(unit, cursor, 0, 'no-mutation', 'const_cast can remove immutability and launder mutable state')
        if kind == 'CXX_REINTERPRET_CAST_EXPR':
            self.add(unit, cursor, 0, 'no-mutation', 'reinterpret_cast type-puns pure values and can launder mutable aliases')
        if kind == 'CSTYLE_CAST_EXPR':
            tokens = token_text(cursor)
            if tokens and tokens[0] == '(':
                depth = 0
                target_tokens = []
                for token in tokens:
                    if token == '(':
                        depth += 1
                        if depth > 1:
                            target_tokens.append(token)
                    elif token == ')':
                        depth -= 1
                        if depth == 0:
                            break
                        target_tokens.append(token)
                    elif depth >= 1:
                        target_tokens.append(token)
                if '&' in target_tokens or '*' in target_tokens:
                    self.add(unit, cursor, 0, 'no-mutation', 'C-style cast to reference/pointer type can launder mutable aliases')
        if kind == 'CXX_THIS_EXPR':
            self.add(unit, cursor, 0, 'no-polymorphism', 'this-based object-oriented dispatch/state is forbidden')
        if kind == 'SWITCH_STMT':
            self.check_switch(cursor, unit)
        if kind in {'CALL_EXPR', 'CXX_OPERATOR_CALL'}:
            self.check_call(cursor, unit)
        if kind in {'DECL_REF_EXPR', 'MEMBER_REF_EXPR', 'VARIABLE_REF'} and cursor.spelling in self.mutable_globals:
            self.add(unit, cursor, 0, 'impure-read', f"reads mutable global state '{cursor.spelling}'")

    def check_switch(self, cursor, unit):
        children = list(cursor.get_children())
        if not children:
            return
        enum_type = children[0].type.spelling.replace('const ', '').replace('enum ', '').strip()
        variants = self.enums.get(enum_type)
        if not variants:
            return
        cases = set()
        has_default = False
        def visit(c):
            nonlocal has_default
            if c.kind.name == 'CASE_STMT':
                for d in c.get_children():
                    if d.kind.name in {'DECL_REF_EXPR', 'UNEXPOSED_EXPR'} and d.spelling:
                        cases.add(d.spelling)
                        break
            if c.kind.name == 'DEFAULT_STMT':
                has_default = True
            for ch in c.get_children():
                visit(ch)
        for child in children[1:]:
            visit(child)
        if has_default or cases != variants:
            missing = sorted(variants - cases)
            detail = f"; missing: {', '.join(missing)}" if missing else '; default branch hides exhaustiveness'
            self.add(unit, cursor, 0, 'non-exhaustive-switch', f'switch over closed enum {enum_type} is not exhaustive{detail}')

    def check_call(self, cursor, unit):
        target = cursor.referenced.spelling if cursor.referenced else cursor.spelling
        target = target or cursor.spelling
        short = last_name(target)
        if not short:
            return
        if BANNED_CALL_RE.search(target):
            self.add(unit, cursor, 0, 'disallowed-call', f"call '{target}' is effectful or outside the positive Library Taming allowlist")
            return
        callback_parameter = bool(
            cursor.referenced
            and cursor.referenced.kind.name == 'PARM_DECL'
            and is_function_pointer_type(cursor.referenced.type)
        )
        allowed = (
            short in PRELUDE_FUNCTIONS
            or short in self.pure_functions
            or callback_parameter
            or self.extra_allowed(target)
        )
        if not allowed:
            self.add(unit, cursor, 0, 'disallowed-call', f"call '{target}' is not in the positive Library Taming allowlist")

        indices = self.hof_indices_for_name(short)
        if indices:
            children = list(cursor.get_children())[1:]
            for index in indices:
                if index < len(children):
                    self.validate_hof_arg(children[index], unit, set())

    def hof_indices_for_name(self, short):
        if short in PRELUDE_HOFS:
            return [PRELUDE_HOFS[short]]
        return self.hof_callbacks.get(short, [])

    def extra_allowed(self, target):
        for raw in self.policy.get('extraAllowedCalls') or []:
            try:
                if re.fullmatch(raw, target) or re.fullmatch(raw.strip('/'), target):
                    return True
            except re.error:
                if raw == target:
                    return True
        return False

    def walk_shell(self, cursor, unit, mutable_names):
        if not visible_in_unit(cursor, unit):
            return
        if cursor.kind.name in {'CALL_EXPR', 'CXX_OPERATOR_CALL'}:
            target = cursor.referenced.spelling if cursor.referenced else cursor.spelling
            short = last_name(target)
            indices = self.hof_indices_for_name(short)
            if indices:
                children = list(cursor.get_children())[1:]
                for index in indices:
                    if index < len(children):
                        self.validate_hof_arg(children[index], unit, mutable_names)
        for child in cursor.get_children():
            self.walk_shell(child, unit, mutable_names)

    def validate_hof_arg(self, arg, unit, mutable_names):
        lambda_cursor = self.find_lambda(arg)
        if lambda_cursor is not None:
            captured = False
            capture_tokens = token_text(lambda_cursor)
            capture_end = capture_tokens.index(']') if ']' in capture_tokens else 0
            if any(token in {'&', '='} for token in capture_tokens[:capture_end]):
                captured = True
            for child in lambda_cursor.get_children():
                if child.kind.name in {'PARM_DECL', 'COMPOUND_STMT'}:
                    break
                if child.kind.name in {'VARIABLE_REF', 'DECL_REF_EXPR'} and child.spelling in mutable_names:
                    captured = True
            before = len(self.violations)
            body = next((c for c in lambda_cursor.get_children() if c.kind.name == 'COMPOUND_STMT'), None)
            if body is not None:
                self.walk(body, unit, True, True, 'COMPOUND_STMT')
            impure = len(self.violations) > before
            del self.violations[before:]
            if captured or impure:
                reason = 'captures mutable shell state' if captured else 'fails purity rules'
                self.add(unit, arg, 0, 'impure-delegate-arg', f'higher-order callback {reason}')
            return
        ref = self.find_decl_ref(arg)
        if ref is not None:
            name = ref.spelling
            referenced = ref.referenced
            if referenced is not None and referenced.kind.name == 'PARM_DECL' and is_function_pointer_type(referenced.type):
                return
            if name in self.pure_functions or name in self.verified_shell_functions:
                return
        self.add(unit, arg, 0, 'impure-delegate-arg', 'higher-order argument must be a pure closure literal or verified pure function reference')

    def find_lambda(self, cursor):
        if cursor.kind.name == 'LAMBDA_EXPR':
            return cursor
        for child in cursor.get_children():
            found = self.find_lambda(child)
            if found is not None:
                return found
        return None

    def find_decl_ref(self, cursor):
        if cursor.kind.name in {'DECL_REF_EXPR', 'VARIABLE_REF'}:
            return cursor
        for child in cursor.get_children():
            found = self.find_decl_ref(child)
            if found is not None:
                return found
        return None


def load_policy(path):
    if not path:
        return {}
    return json.loads(Path(path).read_text(encoding='utf-8'))


def main(argv):
    args = list(argv)
    if args and args[0] == '--pure-fp':
        args = args[1:]
    prelude = None
    policy_path = None
    files = []
    i = 0
    while i < len(args):
        if args[i] == '--prelude' and i + 1 < len(args):
            prelude = args[i + 1]
            i += 2
        elif args[i] == '--policy' and i + 1 < len(args):
            policy_path = args[i + 1]
            i += 2
        else:
            files.append(args[i])
            i += 1
    if not prelude or not files:
        print('usage: pure_fp.py [--pure-fp] --prelude <hpp> [--policy <json>] <files...>', file=sys.stderr)
        return 2
    try:
        policy = load_policy(policy_path)
        paths = [Path(f).resolve() for f in files]
        for path in paths:
            if not path.exists():
                raise ValueError(f'file not found: {path}')
            if path.suffix.lower() not in CPP_EXTENSIONS:
                raise ValueError(f'pure-fp-cpp only supports C++ files: {path}')
        units = [Unit(path, policy) for path in paths]
        analyzer = Analyzer(units, policy, prelude)
        violations = analyzer.analyze()
        print(json.dumps({'violations': violations, 'clangChecked': True}, separators=(',', ':')))
        return 0
    except Exception as exc:
        print(f'pure-fp-cpp backend error: {exc}', file=sys.stderr)
        return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
