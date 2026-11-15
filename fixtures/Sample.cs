using System;
using System.Collections.Generic;

static class Config { public static double Discount = 0.9; }

static class Sample
{
    static readonly Random Rng = new Random();

    static int Base(int id) => Rng.Next(100);

    static double Hidden(int id) => Config.Discount * Base(id);

    static void Writer(List<int> xs) => xs.Add(1);

    static int LocalMut()
    {
        var t = new List<int>();
        t.Add(1);
        return t.Count;
    }

    static int Opaque(Func<int, int> cb, int x) => cb(x);

    static int Partial(List<int> xs)
    {
        if (xs.Count < 0) throw new InvalidOperationException();
        return xs[0];
    }
}
