export type Option<T> =
  | { readonly kind: 'some'; readonly value: T }
  | { readonly kind: 'none' };

export const Option = {
  some<T>(value: T): Option<T> {
    return { kind: 'some', value };
  },
  none<T>(): Option<T> {
    return { kind: 'none' };
  },
} as const;

export type Step<TState, TResult> =
  | { readonly kind: 'continue'; readonly next: TState }
  | { readonly kind: 'done'; readonly value: TResult };

export const Step = {
  continue<TState, TResult>(next: TState): Step<TState, TResult> {
    return { kind: 'continue', next };
  },
  done<TState, TResult>(value: TResult): Step<TState, TResult> {
    return { kind: 'done', value };
  },
} as const;

export type UnfoldStep<TState, TItem> =
  | { readonly kind: 'emit'; readonly item: TItem; readonly next: TState }
  | { readonly kind: 'stop' };

export const UnfoldStep = {
  emit<TState, TItem>(item: TItem, next: TState): UnfoldStep<TState, TItem> {
    return { kind: 'emit', item, next };
  },
  stop<TState, TItem>(): UnfoldStep<TState, TItem> {
    return { kind: 'stop' };
  },
} as const;

export class Vec<T> {
  readonly #items: readonly T[];

  private constructor(items: readonly T[]) {
    this.#items = Object.freeze([...items]);
    Object.freeze(this);
  }

  static of<T>(items: readonly T[]): Vec<T> {
    return new Vec(items);
  }

  get length(): number {
    return this.#items.length;
  }

  toArray(): readonly T[] {
    return this.#items;
  }
}

export const Pure = {
  vec<T>(items: readonly T[]): Vec<T> {
    return Vec.of(items);
  },

  loop<TState, TResult>(
    seed: TState,
    step: (state: TState) => Step<TState, TResult>,
  ): TResult {
    let current = seed;
    for (;;) {
      const next = step(current);
      if (next.kind === 'done') {
        return next.value;
      }
      current = next.next;
    }
  },

  unfold<TState, TItem>(
    seed: TState,
    step: (state: TState) => UnfoldStep<TState, TItem>,
  ): Vec<TItem> {
    const out: TItem[] = [];
    let current = seed;
    for (;;) {
      const next = step(current);
      if (next.kind === 'stop') {
        return Vec.of(out);
      }
      out.push(next.item);
      current = next.next;
    }
  },

  map<T, TResult>(items: Vec<T>, f: (item: T) => TResult): Vec<TResult> {
    const source = items.toArray();
    const out: TResult[] = [];
    for (const item of source) {
      out.push(f(item));
    }
    return Vec.of(out);
  },

  filter<T>(items: Vec<T>, predicate: (item: T) => boolean): Vec<T> {
    const out: T[] = [];
    for (const item of items.toArray()) {
      if (predicate(item)) {
        out.push(item);
      }
    }
    return Vec.of(out);
  },

  flatMap<T, TResult>(items: Vec<T>, f: (item: T) => Vec<TResult>): Vec<TResult> {
    const out: TResult[] = [];
    for (const item of items.toArray()) {
      for (const inner of f(item).toArray()) {
        out.push(inner);
      }
    }
    return Vec.of(out);
  },

  fold<T, TAcc>(items: Vec<T>, seed: TAcc, folder: (acc: TAcc, item: T) => TAcc): TAcc {
    let acc = seed;
    for (const item of items.toArray()) {
      acc = folder(acc, item);
    }
    return acc;
  },

  range(start: number, count: number): Vec<number> {
    const out: number[] = [];
    for (let i = 0; i < count; i += 1) {
      out.push(start + i);
    }
    return Vec.of(out);
  },

  concat<T>(first: Vec<T>, second: Vec<T>): Vec<T> {
    return Vec.of([...first.toArray(), ...second.toArray()]);
  },

  append<T>(items: Vec<T>, item: T): Vec<T> {
    return Vec.of([...items.toArray(), item]);
  },

  find<T>(items: Vec<T>, predicate: (item: T) => boolean): Option<T> {
    for (const item of items.toArray()) {
      if (predicate(item)) {
        return Option.some(item);
      }
    }
    return Option.none();
  },

  at<T>(items: Vec<T>, index: number): Option<T> {
    const source = items.toArray();
    return index >= 0 && index < source.length
      ? Option.some(source[index] as T)
      : Option.none();
  },

  split(text: string, separator: string): Vec<string> {
    return Vec.of(text.split(separator));
  },
} as const;

export const vec = Pure.vec;
export const loop = Pure.loop;
export const unfold = Pure.unfold;
export const map = Pure.map;
export const filter = Pure.filter;
export const flatMap = Pure.flatMap;
export const fold = Pure.fold;
export const range = Pure.range;
export const concat = Pure.concat;
export const append = Pure.append;
export const find = Pure.find;
export const at = Pure.at;
export const split = Pure.split;
