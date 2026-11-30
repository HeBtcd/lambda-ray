use proc_macro2::Span;
use quote::ToTokens;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};
use syn::parse::Parser;
use syn::spanned::Spanned;
use syn::visit::{self, Visit};
use syn::{
    Attribute, BinOp, Expr, ExprCall, ExprClosure, ExprMatch, ExprMethodCall, ExprPath, File, Item,
    ItemEnum, ItemFn, ItemMod, Lit, Meta, Pat, Path as SynPath, ReturnType, Stmt, Type,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Violation {
    pub file: String,
    pub line: usize,
    pub col: usize,
    pub rule: String,
    pub message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PureFpOutput {
    violations: Vec<Violation>,
    rustc_checked: bool,
}

#[derive(Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase", default)]
struct Policy {
    no_comments: bool,
    max_function_lines: Option<usize>,
    max_branches: Option<usize>,
    max_nesting: Option<usize>,
    max_functions_per_file: Option<usize>,
    extra_allowed_calls: Vec<String>,
    pure_modules: Vec<String>,
    pure_paths: Vec<String>,
}

#[derive(Clone)]
enum AllowPattern {
    Exact(String),
    Regex(Regex),
}

impl AllowPattern {
    fn compile(raw: &str) -> Option<Self> {
        if raw.len() > 2 && raw.starts_with('/') && raw.ends_with('/') {
            return Regex::new(&raw[1..raw.len() - 1]).ok().map(Self::Regex);
        }
        if raw.contains('*') {
            let mut out = String::from("^");
            for ch in raw.chars() {
                if ch == '*' {
                    out.push_str(".*");
                } else {
                    out.push_str(&regex::escape(&ch.to_string()));
                }
            }
            out.push('$');
            return Regex::new(&out).ok().map(Self::Regex);
        }
        Some(Self::Exact(raw.to_string()))
    }

    fn matches(&self, value: &str) -> bool {
        match self {
            Self::Exact(x) => x == value,
            Self::Regex(re) => re.is_match(value),
        }
    }
}

fn normalize_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn file_key(path: &Path) -> String {
    let canon = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    normalize_path(&canon).strip_prefix("//?/").map(str::to_string).unwrap_or_else(|| normalize_path(&canon))
}

fn loc(span: Span) -> (usize, usize) {
    let start = span.start();
    (start.line, start.column + 1)
}

fn loc_of<T: Spanned>(node: &T) -> (usize, usize) {
    loc(node.span())
}

fn path_string(path: &SynPath) -> String {
    path.segments
        .iter()
        .map(|s| s.ident.to_string())
        .collect::<Vec<_>>()
        .join("::")
}

fn last_path_segment(path: &SynPath) -> String {
    path.segments
        .last()
        .map(|s| s.ident.to_string())
        .unwrap_or_default()
}

fn type_text(ty: &Type) -> String {
    ty.to_token_stream().to_string().replace(' ', "")
}

fn pat_ident_name(pat: &Pat) -> Option<String> {
    match pat {
        Pat::Ident(p) => Some(p.ident.to_string()),
        Pat::Reference(r) => pat_ident_name(&r.pat),
        Pat::Type(t) => pat_ident_name(&t.pat),
        Pat::Paren(p) => pat_ident_name(&p.pat),
        _ => None,
    }
}

fn pat_has_mut(pat: &Pat) -> bool {
    match pat {
        Pat::Ident(p) => {
            p.mutability.is_some()
                || p.subpat.as_ref().map(|(_, sub)| pat_has_mut(sub)).unwrap_or(false)
        }
        Pat::Reference(r) => r.mutability.is_some() || pat_has_mut(&r.pat),
        Pat::Type(t) => pat_has_mut(&t.pat),
        Pat::Paren(p) => pat_has_mut(&p.pat),
        Pat::Tuple(t) => t.elems.iter().any(pat_has_mut),
        Pat::Slice(s) => s.elems.iter().any(pat_has_mut),
        Pat::Struct(s) => s.fields.iter().any(|f| pat_has_mut(&f.pat)),
        Pat::TupleStruct(t) => t.elems.iter().any(pat_has_mut),
        _ => false,
    }
}

fn has_pure_doc(attrs: &[Attribute]) -> bool {
    attrs.iter().any(|attr| {
        if !attr.path().is_ident("doc") {
            return false;
        }
        if let Meta::NameValue(nv) = &attr.meta {
            if let Expr::Lit(expr_lit) = &nv.value {
                if let Lit::Str(s) = &expr_lit.lit {
                    return s.value().contains("lambda-ray:pure-domain");
                }
            }
        }
        false
    })
}

fn module_name_for_file(path: &Path, _index: usize) -> String {
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("input")
        .to_ascii_lowercase();
    let mut out = String::new();
    for ch in stem.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    if out.is_empty() || out.chars().next().is_some_and(|c| c.is_ascii_digit()) {
        out = format!("m_{out}");
    }
    const KEYWORDS: &[&str] = &[
        "as", "break", "const", "continue", "crate", "else", "enum", "extern", "false", "fn",
        "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub", "ref",
        "return", "self", "static", "struct", "super", "trait", "true", "type", "unsafe", "use",
        "where", "while", "async", "await", "dyn",
    ];
    if KEYWORDS.contains(&out.as_str()) {
        out = format!("m_{out}");
    }
    out
}

fn path_pattern_matches(pattern: &str, abs: &str, file_name: &str) -> bool {
    let pat = normalize_path(Path::new(pattern));
    if pat == abs || pat == file_name {
        return true;
    }
    if let Some(prefix) = pat.strip_suffix("/*") {
        return abs.starts_with(&(prefix.to_string() + "/")) || abs.ends_with(&(String::from("/") + prefix + "/"));
    }
    false
}

#[derive(Default)]
struct Symbols {
    enums: HashMap<String, HashSet<String>>,
    enum_variants: HashSet<String>,
    type_names: HashSet<String>,
    pure_fn_names: HashSet<String>,
    verified_shell_fn_names: HashSet<String>,
    hof_callbacks: HashMap<String, Vec<usize>>,
}

impl Symbols {
    fn insert_hof(&mut self, name: String, indices: Vec<usize>) {
        if !indices.is_empty() {
            self.hof_callbacks.insert(name, indices);
        }
    }
}

const PRELUDE_HOFS: &[(&str, &[usize])] = &[
    ("pure_loop", &[1]),
    ("pure_unfold", &[1]),
    ("pure_map", &[1]),
    ("pure_filter", &[1]),
    ("pure_flat_map", &[1]),
    ("pure_fold", &[2]),
    ("pure_find", &[1]),
];

const PRELUDE_FUNCTIONS: &[&str] = &[
    "pure_vector",
    "pure_loop",
    "pure_unfold",
    "pure_map",
    "pure_filter",
    "pure_flat_map",
    "pure_fold",
    "pure_range",
    "pure_concat",
    "pure_append",
    "pure_find",
    "pure_at",
    "pure_split",
];

const PRELUDE_TYPES: &[&str] = &["Step", "UnfoldStep", "Vector"];

const BANNED_TYPE_NAMES: &[&str] = &[
    "Cell",
    "RefCell",
    "OnceCell",
    "LazyCell",
    "UnsafeCell",
    "Mutex",
    "RwLock",
    "AtomicBool",
    "AtomicU8",
    "AtomicU16",
    "AtomicU32",
    "AtomicU64",
    "AtomicUsize",
    "AtomicI8",
    "AtomicI16",
    "AtomicI32",
    "AtomicI64",
    "AtomicIsize",
    "Vec",
    "HashMap",
    "BTreeMap",
    "HashSet",
    "BTreeSet",
];

const BANNED_METHODS: &[&str] = &[
    "push",
    "push_str",
    "pop",
    "insert",
    "remove",
    "clear",
    "truncate",
    "sort",
    "sort_by",
    "sort_unstable",
    "swap",
    "swap_remove",
    "drain",
    "extend",
    "fill",
    "reverse",
    "rotate_left",
    "rotate_right",
    "replace",
    "take",
    "set",
    "get_mut",
    "borrow_mut",
    "as_mut",
    "iter_mut",
    "into_iter",
    "iter",
];

const ALLOWED_METHODS: &[&str] = &[
    "len",
    "is_empty",
    "as_slice",
    "abs",
    "min",
    "max",
    "clamp",
    "pow",
    "checked_add",
    "checked_sub",
    "checked_mul",
    "checked_div",
    "checked_rem",
    "wrapping_add",
    "wrapping_sub",
    "wrapping_mul",
    "saturating_add",
    "saturating_sub",
    "saturating_mul",
    "parse",
    "to_string",
    "to_owned",
    "map",
    "and_then",
    "or",
    "or_else",
    "unwrap_or",
    "unwrap_or_else",
    "is_some",
    "is_none",
    "ok",
    "err",
    "get",
    "cloned",
    "clone",
    "contains",
    "starts_with",
    "ends_with",
    "trim",
    "trim_start",
    "trim_end",
    "to_lowercase",
    "to_uppercase",
];

const IMPURE_PATH_PREFIXES: &[&str] = &[
    "std::io",
    "std::fs",
    "std::net",
    "std::env",
    "std::process",
    "std::thread",
    "std::time",
    "std::sync",
    "std::cell",
    "core::cell",
    "std::sync::atomic",
    "core::sync::atomic",
];

fn callback_indices_for_fn(item: &ItemFn) -> Vec<usize> {
    let generic_fn_params: HashSet<String> = item
        .sig
        .generics
        .type_params()
        .filter(|tp| {
            tp.bounds.iter().any(|bound| {
                if let syn::TypeParamBound::Trait(tr) = bound {
                    last_path_segment(&tr.path) == "Fn"
                } else {
                    false
                }
            })
        })
        .map(|tp| tp.ident.to_string())
        .collect();

    let mut where_fn_params = HashSet::new();
    if let Some(where_clause) = &item.sig.generics.where_clause {
        for pred in &where_clause.predicates {
            if let syn::WherePredicate::Type(pt) = pred {
                if let Type::Path(type_path) = &pt.bounded_ty {
                    if let Some(ident) = type_path.path.get_ident() {
                        if pt.bounds.iter().any(|bound| {
                            if let syn::TypeParamBound::Trait(tr) = bound {
                                last_path_segment(&tr.path) == "Fn"
                            } else {
                                false
                            }
                        }) {
                            where_fn_params.insert(ident.to_string());
                        }
                    }
                }
            }
        }
    }

    let mut out = Vec::new();
    for (index, input) in item.sig.inputs.iter().enumerate() {
        if let syn::FnArg::Typed(pat_type) = input {
            let is_callback = match &*pat_type.ty {
                Type::ImplTrait(impl_trait) => impl_trait.bounds.iter().any(|bound| {
                    if let syn::TypeParamBound::Trait(tr) = bound {
                        last_path_segment(&tr.path) == "Fn"
                    } else {
                        false
                    }
                }),
                Type::BareFn(_) => true,
                Type::Path(type_path) => type_path
                    .path
                    .get_ident()
                    .is_some_and(|ident| generic_fn_params.contains(&ident.to_string()) || where_fn_params.contains(&ident.to_string())),
                _ => false,
            };
            if is_callback {
                out.push(index);
            }
        }
    }
    out
}

struct FileAst {
    path: PathBuf,
    key: String,
    module: String,
    src: String,
    ast: File,
}

struct Analyzer {
    policy: Policy,
    allow_patterns: Vec<AllowPattern>,
    all_pure: bool,
    files: Vec<FileAst>,
    symbols: Symbols,
    violations: Vec<Violation>,
}

impl Analyzer {
    fn new(files: Vec<FileAst>, policy: Policy) -> Self {
        let has_markers = files.iter().any(|file| file_contains_pure_marker(&file.ast));
        let all_pure = !has_markers && policy.pure_modules.is_empty() && policy.pure_paths.is_empty();
        let allow_patterns = policy
            .extra_allowed_calls
            .iter()
            .filter_map(|raw| AllowPattern::compile(raw))
            .collect();
        Self {
            policy,
            allow_patterns,
            all_pure,
            files,
            symbols: Symbols::default(),
            violations: Vec::new(),
        }
    }

    fn add(&mut self, file: &FileAst, span: Span, rule: &str, message: impl Into<String>) {
        let (line, col) = loc(span);
        self.violations.push(Violation {
            file: file.key.clone(),
            line,
            col,
            rule: rule.to_string(),
            message: message.into(),
        });
    }

    fn file_is_pure(&self, file: &FileAst) -> bool {
        if self.all_pure {
            return true;
        }
        let file_name = file
            .path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
            .replace('\\', "/");
        self.policy.pure_paths.iter().any(|p| path_pattern_matches(p, &file.key, &file_name))
            || self
                .policy
                .pure_modules
                .iter()
                .any(|m| file.module == *m || file.module.starts_with(&(m.clone() + "::")))
    }

    fn module_is_pure(&self, module_path: &str) -> bool {
        self.policy
            .pure_modules
            .iter()
            .any(|m| module_path == *m || module_path.starts_with(&(m.clone() + "::")))
    }

    fn collect_symbols(&mut self) {
        for file_index in 0..self.files.len() {
            let file_module = self.files[file_index].module.clone();
            let file_pure = self.file_is_pure(&self.files[file_index]);
            let items = self.files[file_index].ast.items.clone();
            self.collect_items(&items, &file_module, file_pure, file_index);
        }
    }

    fn collect_items(&mut self, items: &[Item], module_path: &str, inherited_pure: bool, file_index: usize) {
        for item in items {
            let item_pure = inherited_pure || has_pure_doc(item_attrs(item));
            match item {
                Item::Enum(en) => {
                    let name = en.ident.to_string();
                    let variants: HashSet<String> = en.variants.iter().map(|v| v.ident.to_string()).collect();
                    for variant in &variants {
                        self.symbols.enum_variants.insert(variant.clone());
                        self.symbols.enum_variants.insert(format!("{name}::{variant}"));
                    }
                    self.symbols.enums.insert(name.clone(), variants);
                    self.symbols.type_names.insert(name.clone());
                }
                Item::Struct(st) => {
                    self.symbols.type_names.insert(st.ident.to_string());
                }
                Item::Type(ty) => {
                    self.symbols.type_names.insert(ty.ident.to_string());
                }
                Item::Fn(func) => {
                    if item_pure {
                        let name = func.sig.ident.to_string();
                        self.symbols.pure_fn_names.insert(name.clone());
                        self.symbols.pure_fn_names.insert(format!("{module_path}::{name}"));
                        self.symbols.insert_hof(name, callback_indices_for_fn(func));
                    }
                }
                Item::Mod(m) => {
                    if let Some((_, inner)) = &m.content {
                        let child = format!("{module_path}::{}", m.ident);
                        self.collect_items(inner, &child, item_pure, file_index);
                    }
                }
                Item::Impl(imp) => {
                    for impl_item in &imp.items {
                        if let syn::ImplItem::Fn(method) = impl_item {
                            if item_pure {
                                let name = method.sig.ident.to_string();
                                self.symbols.pure_fn_names.insert(name.clone());
                                let as_fn = ItemFn {
                                    attrs: method.attrs.clone(),
                                    vis: method.vis.clone(),
                                    sig: method.sig.clone(),
                                    block: Box::new(method.block.clone()),
                                };
                                self.symbols.insert_hof(name, callback_indices_for_fn(&as_fn));
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }

    fn analyze(mut self) -> Vec<Violation> {
        self.collect_symbols();
        self.collect_verified_shell_functions();
        for file_index in 0..self.files.len() {
            let file_pure = self.file_is_pure(&self.files[file_index]);
            let module = self.files[file_index].module.clone();
            let items = self.files[file_index].ast.items.clone();
            self.scan_items(&items, &module, file_pure, file_index);
            self.check_comments(file_index);
        }
        self.dedup();
        self.violations
    }

    fn dedup(&mut self) {
        let mut seen = HashSet::new();
        self.violations.retain(|v| {
            seen.insert(format!("{}:{}:{}:{}:{}", v.file, v.line, v.col, v.rule, v.message))
        });
    }

    fn collect_verified_shell_functions(&mut self) {
        if self.all_pure {
            return;
        }
        for file_index in 0..self.files.len() {
            let module = self.files[file_index].module.clone();
            let file_pure = self.file_is_pure(&self.files[file_index]);
            let items = self.files[file_index].ast.items.clone();
            self.collect_verified_shell_items(&items, &module, file_pure, file_index);
        }
    }

    fn collect_verified_shell_items(&mut self, items: &[Item], module_path: &str, inherited_pure: bool, file_index: usize) {
        for item in items {
            let item_pure = inherited_pure || has_pure_doc(item_attrs(item)) || self.module_is_pure(module_path);
            match item {
                Item::Fn(func) if !item_pure => {
                    let mut shape_bad = matches!(func.sig.output, ReturnType::Default)
                        || matches!(&func.sig.output, ReturnType::Type(_, ty) if matches!(&**ty, Type::Tuple(tuple) if tuple.elems.is_empty()));
                    for input in &func.sig.inputs {
                        match input {
                            syn::FnArg::Receiver(receiver) => shape_bad |= receiver.mutability.is_some(),
                            syn::FnArg::Typed(pat_type) => shape_bad |= pat_has_mut(&pat_type.pat),
                        }
                    }
                    let before = self.violations.len();
                    if !shape_bad {
                        let mut type_probe = TypeCheckVisitor::new(self, file_index);
                        for input in &func.sig.inputs {
                            if let syn::FnArg::Typed(pat_type) = input {
                                type_probe.visit_type(&pat_type.ty);
                            }
                        }
                        if let ReturnType::Type(_, ty) = &func.sig.output {
                            type_probe.visit_type(ty);
                        }
                        shape_bad = type_probe.analyzer.violations.len() > before;
                    }
                    if !shape_bad {
                        let mut mutable_names = HashSet::new();
                        collect_mut_locals(&func.block, &mut mutable_names);
                        let mut probe = BodyVisitor::new(self, file_index);
                        probe.visit_block(&func.block);
                        shape_bad = self.violations.len() > before || !mutable_names.is_empty();
                    }
                    self.violations.truncate(before);
                    if !shape_bad {
                        let name = func.sig.ident.to_string();
                        self.symbols.verified_shell_fn_names.insert(name.clone());
                        self.symbols.verified_shell_fn_names.insert(format!("{module_path}::{name}"));
                    }
                }
                Item::Mod(m) => {
                    if let Some((_, inner)) = &m.content {
                        let child = format!("{module_path}::{}", m.ident);
                        self.collect_verified_shell_items(inner, &child, item_pure, file_index);
                    }
                }
                _ => {}
            }
        }
    }

    fn scan_items(&mut self, items: &[Item], module_path: &str, inherited_pure: bool, file_index: usize) {
        for item in items {
            let marked = has_pure_doc(item_attrs(item));
            let item_pure = inherited_pure || marked || self.module_is_pure(module_path);
            if item_pure {
                self.scan_pure_item(item, module_path, file_index);
            } else {
                self.scan_shell_item(item, file_index);
            }
            if let Item::Mod(m) = item {
                if let Some((_, inner)) = &m.content {
                    let child = format!("{module_path}::{}", m.ident);
                    self.scan_items(inner, &child, item_pure, file_index);
                }
            }
        }
    }

    fn scan_pure_item(&mut self, item: &Item, module_path: &str, file_index: usize) {
        match item {
            Item::Use(u) => {
                let text = u.tree.to_token_stream().to_string().replace(' ', "");
                let impure = IMPURE_PATH_PREFIXES.iter().any(|p| text.starts_with(p));
                if impure {
                    let span = u.span();
                    let file = self.files[file_index].clone_key();
                    self.add_at(file, span, "disallowed-import", format!("import '{text}' is effectful or mutable-state oriented"));
                } else if !(text.starts_with("crate::") || text.starts_with("self::") || text.starts_with("super::")) {
                    let span = u.span();
                    let file = self.files[file_index].clone_key();
                    self.add_at(file, span, "disallowed-import", format!("external import '{text}' is outside the closed pure dependency graph"));
                }
            }
            Item::Fn(func) => self.scan_pure_function(func, file_index),
            Item::Struct(st) => {
                let mut checker = TypeCheckVisitor::new(self, file_index);
                for field in &st.fields {
                    checker.visit_type(&field.ty);
                }
            }
            Item::Enum(en) => {
                let mut checker = TypeCheckVisitor::new(self, file_index);
                for variant in &en.variants {
                    for field in &variant.fields {
                        checker.visit_type(&field.ty);
                    }
                }
            }
            Item::Const(c) => {
                let mut checker = TypeCheckVisitor::new(self, file_index);
                checker.visit_type(&c.ty);
            }
            Item::Static(s) => {
                if matches!(s.mutability, syn::StaticMutability::Mut(_)) {
                    let span = s.span();
                    let file = self.files[file_index].clone_key();
                    self.add_at(file, span, "no-mutable-static", "static mut is ambient mutable state");
                }
                let mut checker = TypeCheckVisitor::new(self, file_index);
                checker.visit_type(&s.ty);
            }
            Item::Type(ty) => {
                let mut checker = TypeCheckVisitor::new(self, file_index);
                checker.visit_type(&ty.ty);
            }
            Item::Trait(tr) => {
                let span = tr.span();
                let file = self.files[file_index].clone_key();
                self.add_at(file, span, "no-interfaces", "traits are open polymorphic behavior, not closed ADT data");
            }
            Item::Impl(imp) => {
                if imp.trait_.is_some() {
                    let span = imp.span();
                    let file = self.files[file_index].clone_key();
                    self.add_at(file, span, "no-polymorphism", "trait implementations are open polymorphic dispatch in the pure domain");
                }
                for impl_item in &imp.items {
                    if let syn::ImplItem::Fn(method) = impl_item {
                        let as_fn = ItemFn {
                            attrs: method.attrs.clone(),
                            vis: method.vis.clone(),
                            sig: method.sig.clone(),
                            block: Box::new(method.block.clone()),
                        };
                        self.scan_pure_function(&as_fn, file_index);
                    }
                }
            }
            Item::Mod(_) => {}
            Item::Macro(m) => {
                let span = m.span();
                let file = self.files[file_index].clone_key();
                self.add_at(file, span, "disallowed-call", "macro expansion is outside the closed pure subset");
            }
            Item::Union(u) => {
                let span = u.span();
                let file = self.files[file_index].clone_key();
                self.add_at(file, span, "no-unsafe", "unions require unsafe access and are not immutable ADT values");
            }
            Item::ExternCrate(e) => {
                let span = e.span();
                let file = self.files[file_index].clone_key();
                self.add_at(file, span, "disallowed-import", "extern crates are outside the closed pure dependency graph");
            }
            Item::ForeignMod(f) => {
                let span = f.span();
                let file = self.files[file_index].clone_key();
                self.add_at(file, span, "no-unsafe", "extern foreign items are outside the pure domain");
            }
            _ => {}
        }
    }

    fn scan_pure_function(&mut self, func: &ItemFn, file_index: usize) {
        let file = self.files[file_index].clone_key();
        if func.sig.unsafety.is_some() {
            self.add_at(file.clone(), func.sig.span(), "no-unsafe", "unsafe functions are forbidden in the pure domain");
        }
        if func.sig.asyncness.is_some() {
            self.add_at(file.clone(), func.sig.span(), "no-suspends", "async functions are forbidden in the pure domain");
        }
        if matches!(func.sig.output, ReturnType::Default) {
            self.add_at(file.clone(), func.sig.span(), "no-void", "pure-domain functions must return a value");
        }
        if let ReturnType::Type(_, ty) = &func.sig.output {
            if matches!(&**ty, Type::Tuple(tuple) if tuple.elems.is_empty()) {
                self.add_at(file.clone(), ty.span(), "no-void", "pure-domain functions must return a value, not unit");
            }
            let mut checker = TypeCheckVisitor::new(self, file_index);
            checker.visit_type(ty);
        }
        for input in &func.sig.inputs {
            match input {
                syn::FnArg::Receiver(receiver) => {
                    if receiver.mutability.is_some() {
                        self.add_at(file.clone(), receiver.span(), "no-ref-mutation", "&mut self is forbidden in the pure domain");
                    }
                }
                syn::FnArg::Typed(pat_type) => {
                    if pat_has_mut(&pat_type.pat) {
                        self.add_at(file.clone(), pat_type.pat.span(), "no-mutation", "mut bindings are forbidden in the pure domain");
                    }
                    let mut checker = TypeCheckVisitor::new(self, file_index);
                    checker.visit_type(&pat_type.ty);
                }
            }
        }

        let mut body = BodyVisitor::new(self, file_index);
        for index in callback_indices_for_fn(func) {
            if let Some(syn::FnArg::Typed(pat_type)) = func.sig.inputs.iter().nth(index) {
                if let Some(name) = pat_ident_name(&pat_type.pat) {
                    body.trusted_fn_params.insert(name);
                }
            }
        }
        body.visit_block(&func.block);
        let mut metrics = body.metrics;
        let span = func.span();
        metrics.lines = span.end().line.saturating_sub(span.start().line) + 1;
        if let Some(limit) = self.policy.max_function_lines {
            if metrics.lines > limit {
                self.add_at(file.clone(), func.sig.span(), "max-function-lines", format!("function has {} lines (limit {limit})", metrics.lines));
            }
        }
        if let Some(limit) = self.policy.max_branches {
            if metrics.branches > limit {
                self.add_at(file.clone(), func.sig.span(), "max-branches", format!("function has {} branches (limit {limit})", metrics.branches));
            }
        }
        if let Some(limit) = self.policy.max_nesting {
            if metrics.max_nesting > limit {
                self.add_at(file.clone(), func.sig.span(), "max-nesting", format!("function nesting depth is {} (limit {limit})", metrics.max_nesting));
            }
        }
    }

    fn scan_shell_item(&mut self, item: &Item, file_index: usize) {
        if self.all_pure {
            return;
        }
        match item {
            Item::Fn(func) => {
                let mut mutable_names = HashSet::new();
                collect_mut_locals(&func.block, &mut mutable_names);
                let mut visitor = ShellVisitor::new(self, file_index, mutable_names);
                visitor.visit_block(&func.block);
            }
            Item::Impl(imp) => {
                for impl_item in &imp.items {
                    if let syn::ImplItem::Fn(method) = impl_item {
                        let mut mutable_names = HashSet::new();
                        collect_mut_locals(&method.block, &mut mutable_names);
                        let mut visitor = ShellVisitor::new(self, file_index, mutable_names);
                        visitor.visit_block(&method.block);
                    }
                }
            }
            _ => {}
        }
    }

    fn check_comments(&mut self, file_index: usize) {
        if !self.policy.no_comments || !self.file_is_pure(&self.files[file_index]) {
            return;
        }
        let src = self.files[file_index].src.clone();
        if let Some(idx) = find_comment(&src) {
            let prefix = &src[..idx];
            let line = prefix.bytes().filter(|b| *b == b'\n').count() + 1;
            let col = prefix.rsplit('\n').next().map(|s| s.chars().count() + 1).unwrap_or(1);
            let file = self.files[file_index].clone_key();
            self.violations.push(Violation {
                file,
                line,
                col,
                rule: "no-comments".to_string(),
                message: "comments are disabled by policy in pure files".to_string(),
            });
        }
    }

    fn is_allowed_external_path(&self, path: &str) -> bool {
        matches!(path, "std::cmp::min" | "std::cmp::max" | "core::cmp::min" | "core::cmp::max")
            || self.allow_patterns.iter().any(|p| p.matches(path))
    }

    fn is_known_pure_function(&self, path: &str) -> bool {
        let last = path.rsplit("::").next().unwrap_or(path);
        self.symbols.pure_fn_names.contains(path)
            || self.symbols.pure_fn_names.contains(last)
            || PRELUDE_FUNCTIONS.contains(&last)
            || matches!(last, "Some" | "None" | "Ok" | "Err")
            || ((path.starts_with("Step::") || path.starts_with("UnfoldStep::")) && matches!(last, "Continue" | "Done" | "Emit" | "Stop"))
            || self.symbols.enum_variants.contains(path)
            || self.symbols.enum_variants.contains(last)
            || self.symbols.type_names.contains(last)
            || PRELUDE_TYPES.contains(&last)
    }

    fn hof_indices_for_call(&self, path: &str) -> Option<Vec<usize>> {
        let last = path.rsplit("::").next().unwrap_or(path);
        if let Some((_, indices)) = PRELUDE_HOFS.iter().find(|(name, _)| *name == last) {
            return Some(indices.to_vec());
        }
        self.symbols.hof_callbacks.get(last).cloned().or_else(|| self.symbols.hof_callbacks.get(path).cloned())
    }

    fn add_at(&mut self, file: String, span: Span, rule: &str, message: impl Into<String>) {
        let (line, col) = loc(span);
        self.violations.push(Violation {
            file,
            line,
            col,
            rule: rule.to_string(),
            message: message.into(),
        });
    }
}

trait CloneKey {
    fn clone_key(&self) -> String;
}

impl CloneKey for FileAst {
    fn clone_key(&self) -> String {
        self.key.clone()
    }
}

fn item_attrs(item: &Item) -> &[Attribute] {
    match item {
        Item::Const(x) => &x.attrs,
        Item::Enum(x) => &x.attrs,
        Item::ExternCrate(x) => &x.attrs,
        Item::Fn(x) => &x.attrs,
        Item::ForeignMod(x) => &x.attrs,
        Item::Impl(x) => &x.attrs,
        Item::Macro(x) => &x.attrs,
        Item::Mod(x) => &x.attrs,
        Item::Static(x) => &x.attrs,
        Item::Struct(x) => &x.attrs,
        Item::Trait(x) => &x.attrs,
        Item::TraitAlias(x) => &x.attrs,
        Item::Type(x) => &x.attrs,
        Item::Union(x) => &x.attrs,
        Item::Use(x) => &x.attrs,
        _ => &[],
    }
}

fn file_contains_pure_marker(ast: &File) -> bool {
    struct MarkerVisitor(bool);
    impl<'ast> Visit<'ast> for MarkerVisitor {
        fn visit_attribute(&mut self, attr: &'ast Attribute) {
            if has_pure_doc(&[attr.clone()]) {
                self.0 = true;
            }
            visit::visit_attribute(self, attr);
        }
    }
    let mut v = MarkerVisitor(false);
    v.visit_file(ast);
    v.0
}

fn find_comment(src: &str) -> Option<usize> {
    let b = src.as_bytes();
    let is_ident = |c: u8| c.is_ascii_alphanumeric() || c == b'_';
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        if c == b'/' && i + 1 < b.len() && (b[i + 1] == b'/' || b[i + 1] == b'*') {
            return Some(i);
        }
        if c == b'"' {
            i += 1;
            while i < b.len() {
                if b[i] == b'\\' {
                    i += 2;
                } else if b[i] == b'"' {
                    i += 1;
                    break;
                } else {
                    i += 1;
                }
            }
            continue;
        }
        if (c == b'r' || c == b'b')
            && (i == 0 || !is_ident(b[i - 1]))
            && (i + 1 < b.len() && (b[i + 1] == b'"' || b[i + 1] == b'#' || (c == b'b' && b[i + 1] == b'r')))
        {
            let raw = c == b'r' || (c == b'b' && i + 1 < b.len() && b[i + 1] == b'r');
            let mut j = if c == b'b' && i + 1 < b.len() && b[i + 1] == b'r' { i + 2 } else { i + 1 };
            let mut hashes = 0;
            while j < b.len() && b[j] == b'#' {
                hashes += 1;
                j += 1;
            }
            if j < b.len() && b[j] == b'"' {
                j += 1;
                while j < b.len() {
                    if b[j] == b'\\' && !raw {
                        j += 2;
                        continue;
                    }
                    if b[j] == b'"' {
                        let mut k = 0;
                        while k < hashes && j + 1 + k < b.len() && b[j + 1 + k] == b'#' {
                            k += 1;
                        }
                        if k == hashes {
                            j += 1 + hashes;
                            break;
                        }
                    }
                    j += 1;
                }
                i = j;
                continue;
            }
            i += 1;
            continue;
        }
        if c == b'\'' || (c == b'b' && i + 1 < b.len() && b[i + 1] == b'\'') {
            let start = if c == b'b' { i + 1 } else { i };
            if start + 1 < b.len() && b[start + 1] == b'\\' {
                let mut j = start + 2;
                while j < b.len() && b[j] != b'\'' {
                    j += 1;
                }
                i = if j < b.len() { j + 1 } else { b.len() };
                continue;
            }
            if start + 2 < b.len() && b[start + 2] == b'\'' {
                i = start + 3;
                continue;
            }
            i += 1;
            continue;
        }
        i += 1;
    }
    None
}

struct Metrics {
    lines: usize,
    branches: usize,
    max_nesting: usize,
}

impl Default for Metrics {
    fn default() -> Self {
        Self { lines: 1, branches: 0, max_nesting: 0 }
    }
}

struct TypeCheckVisitor<'a> {
    analyzer: &'a mut Analyzer,
    file_index: usize,
}

impl<'a> TypeCheckVisitor<'a> {
    fn new(analyzer: &'a mut Analyzer, file_index: usize) -> Self {
        Self { analyzer, file_index }
    }

    fn add(&mut self, span: Span, rule: &str, message: impl Into<String>) {
        let file = self.analyzer.files[self.file_index].clone_key();
        self.analyzer.add_at(file, span, rule, message);
    }
}

impl<'a, 'ast> Visit<'ast> for TypeCheckVisitor<'a> {
    fn visit_type_reference(&mut self, ty: &'ast syn::TypeReference) {
        if ty.mutability.is_some() {
            self.add(ty.span(), "no-ref-mutation", "&mut references are forbidden in the pure domain");
        }
        visit::visit_type_reference(self, ty);
    }

    fn visit_type_ptr(&mut self, ty: &'ast syn::TypePtr) {
        self.add(ty.span(), "no-unsafe", "raw pointers are forbidden in the pure domain");
        visit::visit_type_ptr(self, ty);
    }

    fn visit_type_trait_object(&mut self, ty: &'ast syn::TypeTraitObject) {
        self.add(ty.span(), "no-polymorphism", "dyn Trait is open polymorphism, not a closed ADT");
        visit::visit_type_trait_object(self, ty);
    }

    fn visit_type_impl_trait(&mut self, ty: &'ast syn::TypeImplTrait) {
        for bound in &ty.bounds {
            if let syn::TypeParamBound::Trait(tr) = bound {
                let name = last_path_segment(&tr.path);
                if name == "FnMut" || name == "FnOnce" {
                    self.add(tr.span(), "impure-delegate-arg", "higher-order parameters must use Fn, not FnMut/FnOnce");
                }
            }
        }
        visit::visit_type_impl_trait(self, ty);
    }

    fn visit_type_path(&mut self, ty: &'ast syn::TypePath) {
        let path = path_string(&ty.path);
        let last = last_path_segment(&ty.path);
        if BANNED_TYPE_NAMES.contains(&last.as_str()) {
            self.add(ty.span(), "disallowed-type", format!("{last} is a mutable or interior-mutable container, not a closed immutable pure value"));
        }
        if IMPURE_PATH_PREFIXES.iter().any(|p| path.starts_with(p)) {
            self.add(ty.span(), "disallowed-type", format!("{path} is effectful or mutable-state oriented"));
        }
        if last == "Vec" && !path.starts_with("crate::pure_fp") {
            self.add(ty.span(), "disallowed-type", "Vec is mutable; use pure_fp::Vector for immutable collections");
        }
        visit::visit_type_path(self, ty);
    }

    fn visit_type_tuple(&mut self, ty: &'ast syn::TypeTuple) {
        if ty.elems.is_empty() {
            self.add(ty.span(), "no-void", "unit is not a meaningful pure return value");
        }
        visit::visit_type_tuple(self, ty);
    }
}

struct BodyVisitor<'a> {
    analyzer: &'a mut Analyzer,
    file_index: usize,
    metrics: Metrics,
    depth: usize,
    trusted_fn_params: HashSet<String>,
}

impl<'a> BodyVisitor<'a> {
    fn new(analyzer: &'a mut Analyzer, file_index: usize) -> Self {
        Self { analyzer, file_index, metrics: Metrics::default(), depth: 0, trusted_fn_params: HashSet::new() }
    }

    fn add(&mut self, span: Span, rule: &str, message: impl Into<String>) {
        let file = self.analyzer.files[self.file_index].clone_key();
        self.analyzer.add_at(file, span, rule, message);
    }

    fn enter_nested(&mut self) {
        self.depth += 1;
        self.metrics.max_nesting = self.metrics.max_nesting.max(self.depth);
    }

    fn leave_nested(&mut self) {
        self.depth = self.depth.saturating_sub(1);
    }

    fn is_verified_delegate_path(&self, path: &SynPath) -> bool {
        let name = path_string(path);
        let last = last_path_segment(path);
        self.trusted_fn_params.contains(&name)
            || self.analyzer.is_known_pure_function(&name)
            || self.analyzer.is_known_pure_function(&last)
            || self.analyzer.symbols.verified_shell_fn_names.contains(&name)
            || self.analyzer.symbols.verified_shell_fn_names.contains(&last)
    }

    fn validate_pure_hof_arg(&mut self, arg: &Expr) {
        match arg {
            Expr::Closure(_) => {}
            Expr::Path(path) if self.is_verified_delegate_path(&path.path) => {}
            Expr::Path(_) => {
                self.add(arg.span(), "impure-delegate-arg", "higher-order argument must be a verified pure function or closed pure closure literal");
            }
            _ => {
                self.add(arg.span(), "impure-delegate-arg", "higher-order argument must be a closure literal or verified pure function reference");
            }
        }
    }

    fn visit_vec_macro_elements(&mut self, mac: &syn::Macro) {
        let tokens = mac.tokens.clone();
        let list_parser = syn::punctuated::Punctuated::<Expr, syn::Token![,]>::parse_terminated;
        if let Ok(exprs) = list_parser.parse2(tokens.clone()) {
            for expr in exprs {
                self.visit_expr(&expr);
            }
            return;
        }

        let mut first = proc_macro2::TokenStream::new();
        let mut second = proc_macro2::TokenStream::new();
        let mut seen_semicolon = false;
        for tree in tokens {
            if !seen_semicolon && matches!(&tree, proc_macro2::TokenTree::Punct(p) if p.as_char() == ';') {
                seen_semicolon = true;
                continue;
            }
            if seen_semicolon {
                second.extend([tree]);
            } else {
                first.extend([tree]);
            }
        }
        if seen_semicolon {
            if let Ok(expr) = syn::parse2::<Expr>(first) {
                self.visit_expr(&expr);
            }
            if let Ok(expr) = syn::parse2::<Expr>(second) {
                self.visit_expr(&expr);
            }
        }
    }
}

fn expr_path_string(expr: &Expr) -> Option<String> {
    match expr {
        Expr::Path(p) => Some(path_string(&p.path)),
        _ => None,
    }
}

impl<'a, 'ast> Visit<'ast> for BodyVisitor<'a> {
    fn visit_item_fn(&mut self, node: &'ast ItemFn) {
        self.analyzer.scan_pure_function(node, self.file_index);
    }

    fn visit_expr_loop(&mut self, node: &'ast syn::ExprLoop) {
        self.add(node.span(), "no-loops", "loop is forbidden; use pure_loop/pure_unfold");
        self.enter_nested();
        visit::visit_expr_loop(self, node);
        self.leave_nested();
    }

    fn visit_expr_while(&mut self, node: &'ast syn::ExprWhile) {
        self.add(node.span(), "no-loops", "while is forbidden; use pure_loop/pure_unfold");
        self.enter_nested();
        visit::visit_expr_while(self, node);
        self.leave_nested();
    }

    fn visit_expr_for_loop(&mut self, node: &'ast syn::ExprForLoop) {
        self.add(node.span(), "no-loops", "for is forbidden; use pure_loop/pure_unfold or combinators");
        self.enter_nested();
        visit::visit_expr_for_loop(self, node);
        self.leave_nested();
    }

    fn visit_expr_async(&mut self, node: &'ast syn::ExprAsync) {
        self.add(node.span(), "no-suspends", "async blocks are forbidden in the pure domain");
        visit::visit_expr_async(self, node);
    }

    fn visit_expr_await(&mut self, node: &'ast syn::ExprAwait) {
        self.add(node.span(), "no-suspends", "await is forbidden in the pure domain");
        visit::visit_expr_await(self, node);
    }

    fn visit_expr_yield(&mut self, node: &'ast syn::ExprYield) {
        self.add(node.span(), "no-suspends", "yield is forbidden in the pure domain");
        visit::visit_expr_yield(self, node);
    }

    fn visit_expr_unsafe(&mut self, node: &'ast syn::ExprUnsafe) {
        self.add(node.span(), "no-unsafe", "unsafe blocks are forbidden in the pure domain");
        visit::visit_expr_unsafe(self, node);
    }

    fn visit_expr_assign(&mut self, node: &'ast syn::ExprAssign) {
        self.add(node.span(), "no-mutation", "assignment is forbidden in the pure domain");
        visit::visit_expr_assign(self, node);
    }

    fn visit_expr_binary(&mut self, node: &'ast syn::ExprBinary) {
        if matches!(
            node.op,
            BinOp::AddAssign(_) | BinOp::SubAssign(_) | BinOp::MulAssign(_) | BinOp::DivAssign(_) |
            BinOp::RemAssign(_) | BinOp::BitXorAssign(_) | BinOp::BitAndAssign(_) | BinOp::BitOrAssign(_) |
            BinOp::ShlAssign(_) | BinOp::ShrAssign(_)
        ) {
            self.add(node.span(), "no-mutation", "compound assignment is forbidden in the pure domain");
        }
        visit::visit_expr_binary(self, node);
    }

    fn visit_expr_reference(&mut self, node: &'ast syn::ExprReference) {
        if node.mutability.is_some() {
            self.add(node.span(), "no-ref-mutation", "&mut expressions are forbidden in the pure domain");
        }
        visit::visit_expr_reference(self, node);
    }

    fn visit_local(&mut self, node: &'ast syn::Local) {
        if pat_has_mut(&node.pat) {
            self.add(node.pat.span(), "no-mutation", "mut bindings are forbidden in the pure domain");
        }
        visit::visit_local(self, node);
    }

    fn visit_stmt(&mut self, node: &'ast Stmt) {
        if let Stmt::Expr(expr, Some(semi)) = node {
            if !matches!(expr, Expr::Return(_) | Expr::Break(_) | Expr::Continue(_)) {
                self.add(semi.span(), "no-discarded-expression", "expression statements discard values; use let single-assignment or return the value");
            }
        }
        if let Stmt::Macro(stmt_macro) = node {
            let name = last_path_segment(&stmt_macro.mac.path);
            self.add(stmt_macro.mac.span(), "disallowed-call", format!("macro '{name}!' is outside the closed pure subset"));
        }
        visit::visit_stmt(self, node);
    }

    fn visit_expr_macro(&mut self, node: &'ast syn::ExprMacro) {
        let name = last_path_segment(&node.mac.path);
        self.add(node.span(), "disallowed-call", format!("macro '{name}!' is outside the closed pure subset"));
        visit::visit_expr_macro(self, node);
    }

    fn visit_item_macro(&mut self, node: &'ast syn::ItemMacro) {
        let name = last_path_segment(&node.mac.path);
        self.add(node.span(), "disallowed-call", format!("macro '{name}!' is outside the closed pure subset"));
    }

    fn visit_expr_if(&mut self, node: &'ast syn::ExprIf) {
        self.metrics.branches += 1;
        self.enter_nested();
        visit::visit_expr_if(self, node);
        self.leave_nested();
    }

    fn visit_expr_match(&mut self, node: &'ast ExprMatch) {
        self.metrics.branches += node.arms.len();
        self.check_match_exhaustive(node);
        self.enter_nested();
        visit::visit_expr_match(self, node);
        self.leave_nested();
    }

    fn visit_expr_call(&mut self, node: &'ast ExprCall) {
        let mut vector_constructor = false;
        if let Some(path) = expr_path_string(&node.func) {
            let last = path.rsplit("::").next().unwrap_or(&path).to_string();
            let impure = IMPURE_PATH_PREFIXES.iter().any(|p| path.starts_with(p));
            if impure {
                self.add(node.span(), "disallowed-call", format!("{path} is effectful or ambient-state oriented"));
            } else if !(self.analyzer.is_known_pure_function(&path) || self.analyzer.is_allowed_external_path(&path) || self.analyzer.is_allowed_external_path(&last)) {
                self.add(node.span(), "disallowed-call", format!("{path} is not in the positive Library Taming allowlist"));
            }
            if let Some(indices) = self.analyzer.hof_indices_for_call(&path) {
                for index in indices {
                    if let Some(arg) = node.args.iter().nth(index) {
                        self.validate_pure_hof_arg(arg);
                    }
                }
            }
            vector_constructor = last == "pure_vector";
        } else {
            self.add(node.span(), "disallowed-call", "dynamic or unresolved call targets are forbidden in the pure domain");
        }

        if vector_constructor {
            for arg in &node.args {
                if let Expr::Macro(expr_macro) = arg {
                    if last_path_segment(&expr_macro.mac.path) == "vec" {
                        self.visit_vec_macro_elements(&expr_macro.mac);
                        continue;
                    }
                }
                self.visit_expr(arg);
            }
        } else {
            visit::visit_expr_call(self, node);
        }
    }

    fn visit_expr_method_call(&mut self, node: &'ast ExprMethodCall) {
        let name = node.method.to_string();
        if BANNED_METHODS.contains(&name.as_str()) {
            self.add(node.span(), "no-mutation", format!("method '{name}' mutates its receiver or creates mutable iterator state"));
        } else if !ALLOWED_METHODS.contains(&name.as_str()) && !self.analyzer.allow_patterns.iter().any(|p| p.matches(&name)) {
            self.add(node.span(), "disallowed-call", format!("method '{name}' is not in the positive Library Taming allowlist"));
        }
        visit::visit_expr_method_call(self, node);
    }

    fn visit_type(&mut self, node: &'ast Type) {
        let mut checker = TypeCheckVisitor::new(self.analyzer, self.file_index);
        checker.visit_type(node);
    }
}

impl<'a> BodyVisitor<'a> {
    fn check_match_exhaustive(&mut self, node: &ExprMatch) {
        let mut arm_variants = HashSet::new();
        let mut has_wildcard = false;
        for arm in &node.arms {
            collect_pat_variants(&arm.pat, &mut arm_variants, &mut has_wildcard);
        }
        if has_wildcard || arm_variants.is_empty() {
            return;
        }
        for (enum_name, variants) in &self.analyzer.symbols.enums {
            let matched_count = variants.iter().filter(|v| arm_variants.contains(*v)).count();
            if matched_count > 0 {
                let missing: Vec<String> = variants
                    .iter()
                    .filter(|v| !arm_variants.contains(*v))
                    .cloned()
                    .collect();
                if !missing.is_empty() {
                    self.add(
                        node.span(),
                        "non-exhaustive-switch",
                        format!("match on closed enum '{enum_name}' does not explicitly cover variants: {}", missing.join(", ")),
                    );
                }
                return;
            }
        }
    }
}

fn collect_pat_variants(pat: &Pat, out: &mut HashSet<String>, wildcard: &mut bool) {
    match pat {
        Pat::Wild(_) => *wildcard = true,
        Pat::Ident(_) => {}
        Pat::Path(p) => {
            out.insert(last_path_segment(&p.path));
        }
        Pat::TupleStruct(t) => {
            out.insert(last_path_segment(&t.path));
            for elem in &t.elems {
                collect_pat_variants(elem, out, wildcard);
            }
        }
        Pat::Struct(s) => {
            out.insert(last_path_segment(&s.path));
            for field in &s.fields {
                collect_pat_variants(&field.pat, out, wildcard);
            }
        }
        Pat::Or(or) => {
            for case in &or.cases {
                collect_pat_variants(case, out, wildcard);
            }
        }
        Pat::Reference(r) => collect_pat_variants(&r.pat, out, wildcard),
        Pat::Paren(p) => collect_pat_variants(&p.pat, out, wildcard),
        Pat::Type(t) => collect_pat_variants(&t.pat, out, wildcard),
        _ => {}
    }
}

fn collect_mut_locals(block: &syn::Block, out: &mut HashSet<String>) {
    struct MutCollector<'x> {
        out: &'x mut HashSet<String>,
    }
    impl<'ast, 'x> Visit<'ast> for MutCollector<'x> {
        fn visit_local(&mut self, node: &'ast syn::Local) {
            if pat_has_mut(&node.pat) {
                if let Some(name) = pat_ident_name(&node.pat) {
                    self.out.insert(name);
                }
            }
            visit::visit_local(self, node);
        }
    }
    let mut collector = MutCollector { out };
    collector.visit_block(block);
}

struct ShellVisitor<'a> {
    analyzer: &'a mut Analyzer,
    file_index: usize,
    mutable_names: HashSet<String>,
}

impl<'a> ShellVisitor<'a> {
    fn new(analyzer: &'a mut Analyzer, file_index: usize, mutable_names: HashSet<String>) -> Self {
        Self { analyzer, file_index, mutable_names }
    }

    fn add(&mut self, span: Span, rule: &str, message: impl Into<String>) {
        let file = self.analyzer.files[self.file_index].clone_key();
        self.analyzer.add_at(file, span, rule, message);
    }

    fn audit_closure(&mut self, closure: &ExprClosure) -> bool {
        let mut captured_mutable = false;
        struct CaptureScan<'x> {
            mutable_names: &'x HashSet<String>,
            captured_mutable: &'x mut bool,
        }
        impl<'ast, 'x> Visit<'ast> for CaptureScan<'x> {
            fn visit_expr_path(&mut self, node: &'ast ExprPath) {
                if node.path.segments.len() == 1 {
                    let name = last_path_segment(&node.path);
                    if self.mutable_names.contains(&name) {
                        *self.captured_mutable = true;
                    }
                }
                visit::visit_expr_path(self, node);
            }
        }
        let mut scan = CaptureScan { mutable_names: &self.mutable_names, captured_mutable: &mut captured_mutable };
        scan.visit_expr(&closure.body);

        let before = self.analyzer.violations.len();
        let mut probe = BodyVisitor::new(self.analyzer, self.file_index);
        probe.visit_expr(&closure.body);
        let added_violations = self.analyzer.violations.len() > before;
        self.analyzer.violations.truncate(before);
        let pure_enough = !added_violations && !captured_mutable;
        !pure_enough
    }

    fn validate_hof_arg(&mut self, arg: &Expr) {
        match arg {
            Expr::Closure(closure) => {
                if self.audit_closure(closure) {
                    self.add(arg.span(), "impure-delegate-arg", "higher-order callback captures mutable shell state or fails purity rules");
                }
            }
            Expr::Path(path) => {
                let name = path_string(&path.path);
                let last = last_path_segment(&path.path);
                if !(self.analyzer.symbols.pure_fn_names.contains(&name)
                    || self.analyzer.symbols.pure_fn_names.contains(&last)
                    || self.analyzer.symbols.verified_shell_fn_names.contains(&name)
                    || self.analyzer.symbols.verified_shell_fn_names.contains(&last))
                {
                    self.add(arg.span(), "impure-delegate-arg", "higher-order argument must be a verified pure function or closed pure closure literal");
                }
            }
            _ => {
                self.add(arg.span(), "impure-delegate-arg", "higher-order argument must be a closure literal or verified pure function reference");
            }
        }
    }
}

impl<'a> BodyVisitor<'a> {
    fn violation_count(&self) -> usize {
        self.analyzer.violations.len()
    }
}

impl<'a, 'ast> Visit<'ast> for ShellVisitor<'a> {
    fn visit_item_fn(&mut self, node: &'ast ItemFn) {
        let mut mutable_names = HashSet::new();
        collect_mut_locals(&node.block, &mut mutable_names);
        let mut visitor = ShellVisitor::new(self.analyzer, self.file_index, mutable_names);
        visitor.visit_block(&node.block);
    }

    fn visit_expr_call(&mut self, node: &'ast ExprCall) {
        if let Some(path) = expr_path_string(&node.func) {
            if let Some(indices) = self.analyzer.hof_indices_for_call(&path) {
                for index in indices {
                    if let Some(arg) = node.args.iter().nth(index) {
                        self.validate_hof_arg(arg);
                    }
                }
            }
        }
        visit::visit_expr_call(self, node);
    }
}

fn load_policy(path: Option<&PathBuf>) -> Result<Policy, String> {
    let Some(path) = path else {
        return Ok(Policy::default());
    };
    let text = fs::read_to_string(path).map_err(|e| format!("failed to read policy {}: {e}", normalize_path(path)))?;
    serde_json::from_str(&text).map_err(|e| format!("failed to parse policy {}: {e}", normalize_path(path)))
}

fn parse_file(path: &Path, index: usize) -> Result<FileAst, String> {
    let src = fs::read_to_string(path).map_err(|e| format!("failed to read {}: {e}", normalize_path(path)))?;
    let ast = syn::parse_file(&src).map_err(|e| format!("failed to parse {}: {e}", normalize_path(path)))?;
    Ok(FileAst {
        path: path.to_path_buf(),
        key: file_key(path),
        module: module_name_for_file(path, index),
        src,
        ast,
    })
}

fn rust_string_literal(value: &str) -> String {
    value.replace('\\', "/").replace('"', "\\\"")
}

fn run_rustc_check(files: &[FileAst], prelude: &Path) -> (bool, Vec<Violation>) {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = env::temp_dir().join(format!("lambda-ray-purefp-rs-{}-{stamp}", std::process::id()));
    if fs::create_dir_all(&tmp).is_err() {
        return (false, Vec::new());
    }
    let prelude_target = tmp.join("pure_fp.rs");
    if fs::copy(prelude, &prelude_target).is_err() {
        let _ = fs::remove_dir_all(&tmp);
        return (false, Vec::new());
    }

    let mut lib = String::from("pub mod pure_fp;\n");
    for file in files {
        lib.push_str(&format!(
            "#[path = \"{}\"]\npub mod {};\n",
            rust_string_literal(&file_key(&file.path)),
            file.module
        ));
    }
    let lib_path = tmp.join("lib.rs");
    if fs::write(&lib_path, lib).is_err() {
        let _ = fs::remove_dir_all(&tmp);
        return (false, Vec::new());
    }
    let out_path = tmp.join("out.rmeta");
    let output = Command::new("rustc")
        .arg("--crate-type=lib")
        .arg("--edition=2024")
        .arg("--error-format=json")
        .arg("--emit=metadata")
        .arg("-o")
        .arg(&out_path)
        .arg(&lib_path)
        .output();

    let mut violations = Vec::new();
    let ok = match output {
        Ok(out) => {
            let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
            for line in text.lines() {
                let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
                    continue;
                };
                if value.get("level").and_then(|x| x.as_str()) != Some("error") {
                    continue;
                }
                let message = value
                    .get("rendered")
                    .and_then(|x| x.as_str())
                    .or_else(|| value.get("message").and_then(|x| x.as_str()))
                    .unwrap_or("rustc error")
                    .lines()
                    .next()
                    .unwrap_or("rustc error")
                    .to_string();
                let span = value
                    .get("spans")
                    .and_then(|x| x.as_array())
                    .and_then(|spans| spans.iter().find(|s| s.get("is_primary").and_then(|p| p.as_bool()).unwrap_or(false)).or_else(|| spans.first()));
                let (file, line_no, col) = span
                    .map(|s| {
                        (
                            s.get("file_name").and_then(|x| x.as_str()).unwrap_or("<unknown>").replace('\\', "/"),
                            s.get("line_start").and_then(|x| x.as_u64()).unwrap_or(1) as usize,
                            s.get("column_start").and_then(|x| x.as_u64()).unwrap_or(1) as usize,
                        )
                    })
                    .unwrap_or_else(|| ("<rustc>".to_string(), 1, 1));
                violations.push(Violation {
                    file,
                    line: line_no,
                    col,
                    rule: "compile-error".to_string(),
                    message,
                });
            }
            out.status.success()
        }
        Err(_) => false,
    };
    let _ = fs::remove_dir_all(&tmp);
    (ok, violations)
}

pub fn run_cli(args: &[String]) -> i32 {
    let mut prelude: Option<PathBuf> = None;
    let mut policy_path: Option<PathBuf> = None;
    let mut input_paths = Vec::new();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--prelude" if i + 1 < args.len() => {
                i += 1;
                prelude = Some(PathBuf::from(&args[i]));
            }
            "--policy" if i + 1 < args.len() => {
                i += 1;
                policy_path = Some(PathBuf::from(&args[i]));
            }
            flag if flag.starts_with('-') => {}
            value => input_paths.push(PathBuf::from(value)),
        }
        i += 1;
    }
    if input_paths.is_empty() {
        eprintln!("lambda-ray-observe --pure-fp requires at least one .rs file");
        return 2;
    }
    let Some(prelude_path) = prelude else {
        eprintln!("lambda-ray-observe --pure-fp requires --prelude");
        return 2;
    };
    let policy = match load_policy(policy_path.as_ref()) {
        Ok(policy) => policy,
        Err(err) => {
            eprintln!("lambda-ray-observe: {err}");
            return 2;
        }
    };

    let mut files = Vec::new();
    for (index, path) in input_paths.iter().enumerate() {
        match parse_file(path, index) {
            Ok(file) => files.push(file),
            Err(err) => {
                eprintln!("lambda-ray-observe: {err}");
                return 2;
            }
        }
    }

    let analyzer = Analyzer::new(files, policy);
    let files_for_rustc = analyzer.files.clone_paths();
    let mut violations = analyzer.analyze();
    let (rustc_ok, rustc_violations) = run_rustc_check(&files_for_rustc, &prelude_path);
    violations.extend(rustc_violations);
    let mut seen = HashSet::new();
    violations.retain(|v| seen.insert(format!("{}:{}:{}:{}:{}", v.file, v.line, v.col, v.rule, v.message)));
    violations.sort_by(|a, b| {
        a.file
            .cmp(&b.file)
            .then(a.line.cmp(&b.line))
            .then(a.col.cmp(&b.col))
            .then(a.rule.cmp(&b.rule))
            .then(a.message.cmp(&b.message))
    });
    let output = PureFpOutput { violations, rustc_checked: rustc_ok };
    match serde_json::to_string(&output) {
        Ok(json) => println!("{json}"),
        Err(err) => {
            eprintln!("lambda-ray-observe: {err}");
            return 1;
        }
    }
    0
}

trait ClonePaths {
    fn clone_paths(&self) -> Vec<FileAstLite>;
}

type FileAstLite = FileAst;

impl ClonePaths for Vec<FileAst> {
    fn clone_paths(&self) -> Vec<FileAstLite> {
        self.iter().map(|f| FileAst {
            path: f.path.clone(),
            key: f.key.clone(),
            module: f.module.clone(),
            src: String::new(),
            ast: File { shebang: None, attrs: Vec::new(), items: Vec::new() },
        }).collect()
    }
}
