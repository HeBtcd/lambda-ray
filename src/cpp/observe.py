"""lambda-ray cpp observer: C++ source -> mechanical event stream.

Lexical observation only (tree-sitter): a binding's home is resolved by scope,
never by judgment. Usage: python observe.py <file.cpp> -> evidence JSON.
"""
import json
import sys
from pathlib import Path

import tree_sitter_cpp
from tree_sitter import Language, Parser

CPP = Language(tree_sitter_cpp.language())
def _repo_root(start):
    d = start
    while not ((d / "schema").exists() or (d / ".git").exists()):
        if d.parent == d:
            return start
        d = d.parent
    return d


ROOT = _repo_root(Path(__file__).resolve().parent)
FILE_SCOPE = "<module>"


def pos(node, file):
    return {"file": file, "line": node.start_point[0] + 1, "col": node.start_point[1] + 1}


def text(node):
    return node.text.decode()


def collect_defs(root):
    """file-scope bindings: {name: home}, plus functions {name: node}."""
    homes, fns = {}, {}
    def visit(node):
        if node.type == "function_definition":
            name = fn_name(node)
            if name:
                fns[name] = node
                homes[name] = "module"
            return  # function bodies are scoped per-function
        for c in node.children:
            visit(c)
    visit(root)
    for decl in root.children:
        if decl.type == "declaration":
            for d in decl.children_by_field_name("declarator"):
                n = first_identifier(d)
                if n and text(n) not in fns:
                    homes[text(n)] = "module"
    return homes, fns


def fn_name(node):
    d = node.child_by_field_name("declarator")
    while d and d.type != "function_declarator":
        if d.type in ("pointer_declarator", "reference_declarator"):
            d = d.child_by_field_name("declarator")
        elif d.type == "qualified_identifier":
            return text(d)
        else:
            d = next((c for c in d.children if c.type.endswith("declarator")), None)
    if not d:
        return None
    ident = d.child_by_field_name("declarator")
    if ident and ident.type == "qualified_identifier":
        return text(ident)
    n = first_identifier(d)
    return text(n) if n else None


def first_identifier(node):
    if node.type in ("identifier", "field_identifier"):
        return node
    for c in node.children:
        r = first_identifier(c)
        if r:
            return r
    return None


def fn_params(node):
    d = node.child_by_field_name("declarator")
    while d and d.type != "function_declarator":
        d = d.child_by_field_name("declarator") or next(
            (c for c in d.children if c.type.endswith("declarator")), None)
    if not d:
        return []
    plist = d.child_by_field_name("parameters")
    out = []
    for i, p in enumerate(plist.children if plist else []):
        if p.type != "parameter_declaration":
            continue
        name = first_identifier(p.child_by_field_name("declarator") or p)
        out.append((text(name) if name else f"arg{i}", i,
                    p.child_by_field_name("default_value") is not None))
    return out


def observe(path):
    path = Path(path).resolve()
    tree = Parser(CPP).parse(path.read_bytes())
    file = str(path.relative_to(ROOT)).replace("\\", "/")
    file_homes, fns = collect_defs(tree.root_node)
    events = []

    def emit(node, base, fn=FILE_SCOPE, via=()):
        events.append({"at": pos(node, file), "fn": fn, "via": list(via), **base})

    for inc in (c for c in tree.root_node.children if c.type == "preproc_include"):
        target = inc.child_by_field_name("path")
        emit(inc, {"kind": "import",
                   "module": text(target).strip('"<>' ) if target else "",
                   "names": []})

    visited = set()

    def scope_locals(body):
        locals_ = {}
        def visit(n):
            if n.type in ("lambda_expression", "function_definition"):
                return
            if n.type == "declaration":
                for d in n.children_by_field_name("declarator"):
                    ident = first_identifier(d)
                    if ident:
                        locals_[text(ident)] = "local"
            if n.type == "init_declarator":
                ident = first_identifier(n)
                if ident:
                    locals_[text(ident)] = "local"
            for c in n.children:
                visit(c)
        visit(body)
        return locals_

    def walk_fn(fn_node, name, via, outer_scopes=()):
        body = fn_node.child_by_field_name("body") or fn_node
        params = fn_params(fn_node)
        homes = dict(file_homes)
        for pname, i, has_default in params:
            homes[pname] = "param"
            emit(fn_node, {"kind": "param", "name": pname, "index": i,
                           "hasDefault": has_default}, name, via)
        locals_ = scope_locals(body)
        homes.update(locals_)
        scopes = outer_scopes + (homes,)
        visit(body, name, via, scopes, params)

    def home_of(name, scopes):
        for s in reversed(scopes):
            if name in s:
                return s[name]
        return "global"

    def write_target(target, emit_ev, scopes):
        base, path = deepest_base(target)
        if base is None:
            emit_ev({"kind": "write", "name": text(target), "home": "unknown", "path": []})
            return
        emit_ev({"kind": "write", "name": base, "home": home_of(base, scopes), "path": path})

    def deepest_base(node):
        n, path = node, []
        while n.type in ("field_expression", "subscript_expression"):
            arg = n.child_by_field_name("argument")
            if n.type == "subscript_expression":
                path.insert(0, "(index)")
            else:
                field = n.child_by_field_name("field")
                path.insert(0, text(field) if field else "?")
            n = n.child_by_field_name("argument") if n.type == "field_expression" \
                else n.child_by_field_name("value")
            if n is None:
                return None, []
        if n.type == "identifier":
            return text(n), path
        if n.type == "this":
            return "this", path
        return None, []

    def call_event(node, emit_ev, fn_name, via, scopes):
        callee = node.child_by_field_name("function")
        if callee is None:
            emit_ev({"kind": "call", "expression": text(node), "resolved": False,
                     "reason": "dynamic"})
            return
        if callee.type == "identifier":
            name = text(callee)
            if home_of(name, scopes) == "param":
                emit_ev({"kind": "call", "expression": name, "resolved": False,
                         "reason": "param", "name": name})
                return
            emit_ev({"kind": "call", "expression": name, "resolved": True,
                     "target": name, "name": name})
            follow(name, node, fn_name, via, emit_ev)
            return
        if callee.type == "field_expression":
            arg = callee.child_by_field_name("argument")
            field = callee.child_by_field_name("field")
            recv = text(arg) if arg else "?"
            recv_home = home_of(recv, scopes) if arg and arg.type == "identifier" else "unknown"
            target = f"{recv}.{text(field)}" if field else recv
            resolved = target in fns
            emit_ev({"kind": "call", "expression": text(callee), "resolved": resolved,
                     "target": target, "reason": None if resolved else "opaque",
                     "receiverHome": recv_home,
                     "path": [text(field)] if field else []})
            return
        if callee.type == "qualified_identifier":
            emit_ev({"kind": "call", "expression": text(callee), "resolved": False,
                     "reason": "opaque", "target": text(callee)})
            return
        emit_ev({"kind": "call", "expression": text(callee), "resolved": False,
                 "reason": "dynamic"})

    def follow(name, call_node, fn_name, via, emit_ev):
        target = fns.get(name)
        if not target:
            return
        if name in visited:
            emit_ev({"kind": "recursion", "name": name})
            return
        visited.add(name)
        walk_fn(target, name, via + ({"fn": name, "at": pos(call_node, file)},))
        visited.discard(name)

    def visit(node, fn_name, via, scopes, params):
        if node.type == "lambda_expression":
            emit_ev = lambda base: emit(node, base, fn_name, via)
            emit_ev({"kind": "alloc", "shape": "function"})
            cap = node.child_by_field_name("captures")
            if cap:
                for c in cap.children:
                    if c.type == "identifier":
                        emit(c, {"kind": "capture", "name": text(c),
                                 "home": home_of(text(c), scopes)}, fn_name, via)
            return
        if node.type == "function_definition":
            return  # nested defs handled by collect/follow
        emit_ev = lambda base: emit(node, base, fn_name, via)

        t = node.type
        if t == "assignment_expression":
            write_target(node.child_by_field_name("left"), emit_ev, scopes)
            right = node.child_by_field_name("right")
            if right:
                visit(right, fn_name, via, scopes, params)
            return
        if t == "update_expression":
            arg = next((c for c in node.children if c.type != "comment"), None)
            if arg:
                write_target(arg, emit_ev, scopes)
            return
        if t == "call_expression":
            call_event(node, emit_ev, fn_name, via, scopes)
            args = node.child_by_field_name("arguments")
            if args:
                for a in args.children:
                    visit(a, fn_name, via, scopes, params)
            return
        if t == "new_expression":
            emit_ev({"kind": "alloc", "shape": "object"})
        elif t == "return_statement":
            emit_ev({"kind": "return"})
        elif t == "throw_statement":
            emit_ev({"kind": "throw"})
        elif t == "if_statement":
            emit_ev({"kind": "branch", "branchKind": "if"})
        elif t == "conditional_expression":
            emit_ev({"kind": "branch", "branchKind": "ternary"})
        elif t == "switch_statement":
            emit_ev({"kind": "branch", "branchKind": "switch"})
        elif t == "catch_clause":
            emit_ev({"kind": "branch", "branchKind": "catch"})
        elif t == "for_statement":
            emit_ev({"kind": "loop", "loopKind": "for"})
        elif t == "for_range_loop":
            emit_ev({"kind": "loop", "loopKind": "for-of"})
        elif t == "while_statement":
            emit_ev({"kind": "loop", "loopKind": "while"})
        elif t == "do_statement":
            emit_ev({"kind": "loop", "loopKind": "do"})
        elif t == "co_yield_statement":
            emit_ev({"kind": "suspend", "suspendKind": "yield"})
        elif t == "co_await_expression":
            emit_ev({"kind": "suspend", "suspendKind": "await"})
        elif t == "identifier":
            name = text(node)
            if is_read_position(node) and name in {p[0] for p in params} | set().union(*scopes):
                emit_ev({"kind": "read", "name": name,
                         "home": home_of(name, scopes), "binding": "value"})
        for c in node.children:
            visit(c, fn_name, via, scopes, params)

    def is_read_position(node):
        p = node.parent
        if p is None:
            return False
        if p.type == "field_expression" and p.child_by_field_name("field") == node:
            return False
        if p.type == "call_expression" and p.child_by_field_name("function") == node:
            return False
        if p.type == "assignment_expression" and p.child_by_field_name("left") == node:
            return False
        if p.type in ("init_declarator", "parameter_declaration", "function_declarator"):
            return False
        if p.type == "field_expression":
            return True  # receiver position: obj in obj.method
        return True

    for name, node in fns.items():
        emit(node, {"kind": "def", "name": name, "defKind": "function"}, name)
        walk_fn(node, name, ())

    return {"target": {"file": file, "name": "<all>"}, "language": "cpp",
            "events": events, "readings": []}


if __name__ == "__main__":
    print(json.dumps(observe(sys.argv[1]), indent=1))
