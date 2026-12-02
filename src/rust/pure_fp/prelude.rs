#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Step<TState, TResult> {
    Continue(TState),
    Done(TResult),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UnfoldStep<TState, TItem> {
    Emit(TItem, TState),
    Stop,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Vector<T> {
    items: Vec<T>,
}

impl<T> Vector<T> {
    pub fn from_vec(items: Vec<T>) -> Self {
        Self { items }
    }

    pub fn empty() -> Self {
        Self { items: Vec::new() }
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    pub fn as_slice(&self) -> &[T] {
        &self.items
    }
}

pub fn pure_vector<T>(items: Vec<T>) -> Vector<T> {
    Vector::from_vec(items)
}

pub fn pure_loop<TState, TResult, F>(seed: TState, step: F) -> TResult
where
    F: Fn(TState) -> Step<TState, TResult>,
{
    let mut current = seed;
    loop {
        match step(current) {
            Step::Continue(next) => current = next,
            Step::Done(value) => return value,
        }
    }
}

pub fn pure_unfold<TState, TItem, F>(seed: TState, step: F) -> Vector<TItem>
where
    F: Fn(TState) -> UnfoldStep<TState, TItem>,
{
    let mut out = Vec::new();
    let mut current = seed;
    loop {
        match step(current) {
            UnfoldStep::Emit(item, next) => {
                out.push(item);
                current = next;
            }
            UnfoldStep::Stop => return Vector::from_vec(out),
        }
    }
}

pub fn pure_map<T, TResult, F>(items: &Vector<T>, f: F) -> Vector<TResult>
where
    F: Fn(&T) -> TResult,
{
    let mut out = Vec::with_capacity(items.len());
    for item in items.as_slice() {
        out.push(f(item));
    }
    Vector::from_vec(out)
}

pub fn pure_filter<T, F>(items: &Vector<T>, predicate: F) -> Vector<T>
where
    T: Clone,
    F: Fn(&T) -> bool,
{
    let mut out = Vec::new();
    for item in items.as_slice() {
        if predicate(item) {
            out.push(item.clone());
        }
    }
    Vector::from_vec(out)
}

pub fn pure_flat_map<T, TResult, F>(items: &Vector<T>, f: F) -> Vector<TResult>
where
    TResult: Clone,
    F: Fn(&T) -> Vector<TResult>,
{
    let mut out = Vec::new();
    for item in items.as_slice() {
        for inner in f(item).as_slice() {
            out.push(inner.clone());
        }
    }
    Vector::from_vec(out)
}

pub fn pure_fold<T, TAcc, F>(items: &Vector<T>, seed: TAcc, folder: F) -> TAcc
where
    F: Fn(TAcc, &T) -> TAcc,
{
    let mut acc = seed;
    for item in items.as_slice() {
        acc = folder(acc, item);
    }
    acc
}

pub fn pure_range(start: i64, count: usize) -> Vector<i64> {
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        out.push(start + i as i64);
    }
    Vector::from_vec(out)
}

pub fn pure_concat<T>(first: &Vector<T>, second: &Vector<T>) -> Vector<T>
where
    T: Clone,
{
    let mut out = Vec::with_capacity(first.len() + second.len());
    out.extend(first.as_slice().iter().cloned());
    out.extend(second.as_slice().iter().cloned());
    Vector::from_vec(out)
}

pub fn pure_append<T>(items: &Vector<T>, item: T) -> Vector<T>
where
    T: Clone,
{
    let mut out = Vec::with_capacity(items.len() + 1);
    out.extend(items.as_slice().iter().cloned());
    out.push(item);
    Vector::from_vec(out)
}

pub fn pure_find<T, F>(items: &Vector<T>, predicate: F) -> Option<T>
where
    T: Clone,
    F: Fn(&T) -> bool,
{
    for item in items.as_slice() {
        if predicate(item) {
            return Some(item.clone());
        }
    }
    None
}

pub fn pure_at<T>(items: &Vector<T>, index: usize) -> Option<T>
where
    T: Clone,
{
    items.as_slice().get(index).cloned()
}

pub fn pure_split(text: &str, separator: char) -> Vector<String> {
    Vector::from_vec(text.split(separator).map(str::to_owned).collect())
}
