const config = { rate: 2 };

function base() {
  return Math.random();
}

export const good = (a: number, b: number) => a + b;

export const hidden = () => config.rate * base();

export const writer = (xs: number[]) => {
  xs.push(1);
  return xs;
};

export const localMut = (n: number) => {
  const t: number[] = [];
  t.push(n);
  return t.length;
};

export const opaque = (cb: () => number) => cb() + 1;

export const partial = (xs: number[]) => xs[0];
