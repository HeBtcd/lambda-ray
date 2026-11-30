#nullable enable
using System;
using System.Collections.Immutable;

namespace LambdaRay.PureFp
{
    [AttributeUsage(AttributeTargets.Class | AttributeTargets.Struct | AttributeTargets.Method | AttributeTargets.Assembly)]
    public sealed class PureDomainAttribute : Attribute
    {
    }

    public abstract record Option<T>
    {
        private Option() { }

        public sealed record Some(T Value) : Option<T>;
        public sealed record None() : Option<T>;
    }

    public static class Option
    {
        public static Option<T> Some<T>(T value) => new Option<T>.Some(value);
        public static Option<T> None<T>() => new Option<T>.None();
    }

    public abstract record Step<TState, TResult>
    {
        private Step() { }

        public sealed record Continue(TState Next) : Step<TState, TResult>;
        public sealed record Done(TResult Value) : Step<TState, TResult>;
    }

    public static class Step
    {
        public static Step<TState, TResult> Continue<TState, TResult>(TState next) =>
            new Step<TState, TResult>.Continue(next);

        public static Step<TState, TResult> Done<TState, TResult>(TResult value) =>
            new Step<TState, TResult>.Done(value);
    }

    public abstract record UnfoldStep<TState, TItem>
    {
        private UnfoldStep() { }

        public sealed record Emit(TItem Item, TState Next) : UnfoldStep<TState, TItem>;
        public sealed record Stop() : UnfoldStep<TState, TItem>;
    }

    public static class UnfoldStep
    {
        public static UnfoldStep<TState, TItem> Emit<TState, TItem>(TItem item, TState next) =>
            new UnfoldStep<TState, TItem>.Emit(item, next);

        public static UnfoldStep<TState, TItem> Stop<TState, TItem>() =>
            new UnfoldStep<TState, TItem>.Stop();
    }

    public static class Pure
    {
        private static ImmutableArray<T> Safe<T>(ImmutableArray<T> items) =>
            items.IsDefault ? ImmutableArray<T>.Empty : items;

        public static TResult Loop<TState, TResult>(TState seed, Func<TState, Step<TState, TResult>> step)
        {
            var current = seed;
            while (true)
            {
                switch (step(current))
                {
                    case Step<TState, TResult>.Continue cont:
                        current = cont.Next;
                        break;
                    case Step<TState, TResult>.Done done:
                        return done.Value;
                    default:
                        throw new InvalidOperationException("Invalid Step variant.");
                }
            }
        }

        public static ImmutableArray<TItem> Unfold<TState, TItem>(
            TState seed,
            Func<TState, UnfoldStep<TState, TItem>> step)
        {
            var builder = ImmutableArray.CreateBuilder<TItem>();
            var current = seed;
            while (true)
            {
                switch (step(current))
                {
                    case UnfoldStep<TState, TItem>.Emit emit:
                        builder.Add(emit.Item);
                        current = emit.Next;
                        break;
                    case UnfoldStep<TState, TItem>.Stop:
                        return builder.ToImmutable();
                    default:
                        throw new InvalidOperationException("Invalid UnfoldStep variant.");
                }
            }
        }

        public static ImmutableArray<TResult> Map<T, TResult>(ImmutableArray<T> items, Func<T, TResult> f)
        {
            var source = Safe(items);
            var builder = ImmutableArray.CreateBuilder<TResult>(source.Length);
            for (var i = 0; i < source.Length; i++)
            {
                builder.Add(f(source[i]));
            }
            return builder.MoveToImmutable();
        }

        public static ImmutableArray<T> Filter<T>(ImmutableArray<T> items, Func<T, bool> predicate)
        {
            var source = Safe(items);
            var builder = ImmutableArray.CreateBuilder<T>();
            for (var i = 0; i < source.Length; i++)
            {
                var item = source[i];
                if (predicate(item))
                {
                    builder.Add(item);
                }
            }
            return builder.ToImmutable();
        }

        public static ImmutableArray<TResult> FlatMap<T, TResult>(
            ImmutableArray<T> items,
            Func<T, ImmutableArray<TResult>> f)
        {
            var source = Safe(items);
            var builder = ImmutableArray.CreateBuilder<TResult>();
            for (var i = 0; i < source.Length; i++)
            {
                var inner = Safe(f(source[i]));
                for (var j = 0; j < inner.Length; j++)
                {
                    builder.Add(inner[j]);
                }
            }
            return builder.ToImmutable();
        }

        public static TAcc Fold<T, TAcc>(ImmutableArray<T> items, TAcc seed, Func<TAcc, T, TAcc> folder)
        {
            var source = Safe(items);
            var acc = seed;
            for (var i = 0; i < source.Length; i++)
            {
                acc = folder(acc, source[i]);
            }
            return acc;
        }

        public static ImmutableArray<int> Range(int start, int count)
        {
            if (count <= 0)
            {
                return ImmutableArray<int>.Empty;
            }
            var builder = ImmutableArray.CreateBuilder<int>(count);
            for (var i = 0; i < count; i++)
            {
                builder.Add(start + i);
            }
            return builder.MoveToImmutable();
        }

        public static ImmutableArray<T> Concat<T>(ImmutableArray<T> first, ImmutableArray<T> second)
        {
            var a = Safe(first);
            var b = Safe(second);
            if (a.IsEmpty) return b;
            if (b.IsEmpty) return a;
            var builder = ImmutableArray.CreateBuilder<T>(a.Length + b.Length);
            builder.AddRange(a);
            builder.AddRange(b);
            return builder.MoveToImmutable();
        }

        public static ImmutableArray<T> Append<T>(ImmutableArray<T> items, T item) =>
            Safe(items).Add(item);

        public static Option<T> Find<T>(ImmutableArray<T> items, Func<T, bool> predicate)
        {
            var source = Safe(items);
            for (var i = 0; i < source.Length; i++)
            {
                var item = source[i];
                if (predicate(item))
                {
                    return new Option<T>.Some(item);
                }
            }
            return new Option<T>.None();
        }

        public static Option<T> At<T>(ImmutableArray<T> items, int index)
        {
            var source = Safe(items);
            if (index < 0 || index >= source.Length)
            {
                return new Option<T>.None();
            }
            return new Option<T>.Some(source[index]);
        }

        public static Option<TValue> Get<TKey, TValue>(ImmutableDictionary<TKey, TValue> dict, TKey key)
            where TKey : notnull =>
            dict.TryGetValue(key, out var value)
                ? new Option<TValue>.Some(value)
                : new Option<TValue>.None();

        public static ImmutableArray<string> Split(string text, char separator) =>
            ImmutableArray.Create(text.Split(separator));

        public static ImmutableDictionary<TKey, TValue> ToMap<T, TKey, TValue>(
            ImmutableArray<T> items,
            Func<T, TKey> keySelector,
            Func<T, TValue> valueSelector)
            where TKey : notnull
        {
            var source = Safe(items);
            var builder = ImmutableDictionary.CreateBuilder<TKey, TValue>();
            for (var i = 0; i < source.Length; i++)
            {
                var item = source[i];
                builder[keySelector(item)] = valueSelector(item);
            }
            return builder.ToImmutable();
        }
    }
}
