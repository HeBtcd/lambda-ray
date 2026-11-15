export const good = (a, b) => a + b;

export const nondet = () => Math.random();

export const writer = (xs) => {
  xs.push(1);
  return xs;
};

export const partial = (x) => {
  if (x < 0) throw new Error('neg');
  return x;
};

export const localMut = (n) => {
  const t = [];
  t.push(n);
  return t.length;
};
