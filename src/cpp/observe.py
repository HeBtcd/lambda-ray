"""lambda-ray cpp observer: C++ source -> event stream (tree-sitter)."""
import json
import sys
from pathlib import Path

import tree_sitter_cpp
from tree_sitter import Language, Parser

CPP = Language(tree_sitter_cpp.language())
SIMPLE_EVENTS = {
    "throw_statement": {"kind": "throw"},
    "catch_clause": {"kind": "branch", "branchKind": "catch"},
    "while_statement": {"kind": "loop", "loopKind": "while"},
    "do_statement": {"kind": "loop", "loopKind": "do"},
    "co_yield_statement": {"kind": "suspend"},
    "co_await_expression": {"kind": "suspend"},
}

def txt(n):
    return n.text.decode()

def first_id(node):
    if node.type in ("identifier", "field_identifier"):
        return node
    for c in node.children:
        r = first_id(c)
        if r:
            return r
    return None

def fn_name(node):
    d = node.child_by_field_name("declarator")
    while d and d.type != "function_declarator":
        if d.type == "qualified_identifier":
            return txt(d)
        d = d.child_by_field_name("declarator") or next((c for c in d.children if c.type.endswith("declarator")), None)
    if not d:
        return None
    ident = d.child_by_field_name("declarator")
    if ident and ident.type == "qualified_identifier":
        return txt(ident)
    n = first_id(d)
    return txt(n) if n else None

def fn_params(node):
    d = node.child_by_field_name("declarator")
    while d and d.type != "function_declarator":
        d = d.child_by_field_name("declarator") or next((c for c in d.children if c.type.endswith("declarator")), None)
    plist = d.child_by_field_name("parameters") if d else None
    return [txt(n) for p in (plist.children if plist else []) if p.type == "parameter_declaration"
            for n in [first_id(p.child_by_field_name("declarator") or p)] if n]

def deepest_base(node):
    n, path = node, []
    while n.type in ("field_expression", "subscript_expression"):
        if n.type == "subscript_expression":
            path.insert(0, "(index)")
            n = n.child_by_field_name("value")
        else:
            f = n.child_by_field_name("field")
            path.insert(0, txt(f) if f else "?")
            n = n.child_by_field_name("argument")
        if n is None:
            return None, []
    return (txt(n), path) if n.type == "identifier" else ("this", path) if n.type == "this" else (None, [])

def observe(path):
    p = Path(path).resolve()
    tree = Parser(CPP).parse(p.read_bytes())
    file = p.name
    fns, file_homes, events = {}, {}, []
    for c in tree.root_node.children:
        if c.type == "function_definition" and (name := fn_name(c)):
            fns[name] = c
            file_homes[name] = "module"
        elif c.type == "declaration":
            for d in c.children_by_field_name("declarator"):
                if (n := first_id(d)) and txt(n) not in fns:
                    file_homes[txt(n)] = "module"

    def emit(node, fn, base):
        events.append({"at": {"file": file, "line": node.start_point[0] + 1, "col": node.start_point[1] + 1}, "fn": fn, **base})

    def home_of(name, scopes):
        for s in reversed(scopes):
            if name in s:
                return s[name]
        return "global"

    def is_read(node):
        par = node.parent
        if not par:
            return False
        if par.type == "field_expression" and par.child_by_field_name("field") == node:
            return False
        if par.type == "call_expression" and par.child_by_field_name("function") == node:
            return False
        if par.type == "assignment_expression" and par.child_by_field_name("left") == node:
            return False
        return par.type not in ("init_declarator", "parameter_declaration", "function_declarator")

    def visit(node, fn, scopes):
        t = node.type
        if t in ("lambda_expression", "function_definition"):
            return
        if t == "assignment_expression":
            left = node.child_by_field_name("left")
            base, path = deepest_base(left)
            emit(node, fn, {"kind": "write", "name": base or txt(left), "home": home_of(base, scopes) if base else "unknown", "path": path})
            if r := node.child_by_field_name("right"):
                visit(r, fn, scopes)
            return
        if t == "update_expression":
            if arg := next((c for c in node.children if c.type != "comment"), None):
                base, path = deepest_base(arg)
                emit(node, fn, {"kind": "write", "name": base or txt(arg), "home": home_of(base, scopes) if base else "unknown", "path": path})
            return
        if t == "call_expression":
            callee = node.child_by_field_name("function")
            if callee is None:
                emit(node, fn, {"kind": "call", "expression": txt(node), "resolved": False, "reason": "dynamic"})
            elif callee.type == "identifier":
                cname = txt(callee)
                if home_of(cname, scopes) == "param":
                    emit(node, fn, {"kind": "call", "expression": cname, "resolved": False, "reason": "param", "name": cname})
                else:
                    emit(node, fn, {"kind": "call", "expression": cname, "resolved": True, "target": cname, "name": cname})
                    if cname == fn:
                        emit(node, fn, {"kind": "recursion", "name": cname})
            elif callee.type == "field_expression":
                arg, field = callee.child_by_field_name("argument"), callee.child_by_field_name("field")
                recv = txt(arg) if arg else "?"
                target = f"{recv}.{txt(field)}" if field else recv
                resolved = target in fns
                emit(node, fn, {"kind": "call", "expression": txt(callee), "resolved": resolved, "target": target,
                                "reason": None if resolved else "opaque",
                                "receiverHome": home_of(recv, scopes) if arg and arg.type == "identifier" else "unknown",
                                "path": [txt(field)] if field else []})
            else:
                emit(node, fn, {"kind": "call", "expression": txt(callee), "resolved": False, "reason": "opaque" if callee.type == "qualified_identifier" else "dynamic"})
            if args := node.child_by_field_name("arguments"):
                for a in args.children:
                    visit(a, fn, scopes)
            return
        if t in SIMPLE_EVENTS:
            emit(node, fn, SIMPLE_EVENTS[t])
        elif t == "identifier" and is_read(node):
            name = txt(node)
            if any(name in s for s in scopes):
                emit(node, fn, {"kind": "read", "name": name, "home": home_of(name, scopes), "binding": "value"})
        for c in node.children:
            visit(c, fn, scopes)

    for name, fn_node in fns.items():
        emit(fn_node, name, {"kind": "def", "name": name})
        body = fn_node.child_by_field_name("body") or fn_node
        homes = dict(file_homes, **{p: "param" for p in fn_params(fn_node)})
        def scan_locals(n):
            if n.type in ("lambda_expression", "function_definition"):
                return
            if n.type in ("declaration", "init_declarator") and (i := first_id(n)):
                homes.setdefault(txt(i), "local")
            for c in n.children:
                scan_locals(c)
        scan_locals(body)
        visit(body, name, (homes,))

    return {"target": {"file": file, "name": "<all>"}, "language": "cpp", "events": events, "readings": []}

if __name__ == "__main__":
    print(json.dumps(observe(sys.argv[1]), indent=1))
