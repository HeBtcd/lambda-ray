---
name: lambda-ray
description: "Primitive functional design moments, kernel to boundary: referential transparency, lazy evaluation, total functional programming, higher-order functions, recursion schemes, program calculation, the value of values, essential and accidental state, illegal-state modeling, parse-don't-validate, parametricity, type classes, functional core/imperative shell, dependency interpretation, resources, composable memory transactions, and property-based testing. Use when modeling domains, composing behavior, structuring repetition, deciding strictness or laziness, repairing partial functions, untangling state, placing or representing effects, managing resources or concurrency, transforming cost, or judging abstraction."
---

# Functional Programming

Recast functional design as seventeen established moments ordered kernel, data, boundary, proof. Treat the order as dependency, not sequence: evaluation semantics, repetition shape, and totality form one co-design cluster; abstraction shape and effect reification form another.

1. **[Referential transparency](https://www.cs.cmu.edu/~crary/819-f09/Strachey67.pdf)**: Make hidden inputs explicit arguments, judge purity by caller-visible behavior, and choose the equality substitution assumes; unobservable local mutation is lawful, but IEEE floating point violates reflexivity (Strachey, 1967; Chiusano & Bjarnason, [Functional Programming in Scala](https://livebook.manning.com/book/functional-programming-in-scala/chapter-1), 2014).

> [...] if we wish to find the value of an expression which contains a sub-expression, the only thing we need to know about the sub-expression is its value.

2. **[Lazy evaluation](https://www.cs.kent.ac.uk/people/staff/dat/miranda/whyfp90.pdf)**: Decide strictness, sharing, and forcing depth as one semantics, whether inherited from the host language or chosen (Hughes, 1990; [Data.List](https://hackage.haskell.org/package/base/docs/Data-List.html), n.d.). Laziness glues producers to consumers without materializing intermediates but suspends work in thunks; `foldr` can short-circuit before consuming infinite input where strict folds cannot, lazy `foldl` accumulates thunks, and `foldl'` forces the accumulator.

3. **[Total functional programming](https://www.jucs.org/jucs_10_7/total_functional_programming/jucs_10_07_0751_0768_turner.pdf)**: Hold every function total, with no partial functions: every input yields a result, recursion is well-founded, and corecursion stays productive (Turner, 2004). Use refined inputs, weakened outputs (`Maybe`), and the distinction between finite data and potentially infinite codata to discharge it.

4. **[Higher-order functions](https://www.cs.kent.ac.uk/people/staff/dat/miranda/whyfp90.pdf)**: Compose behavior as a value: pass, return, curry, and partially apply functions, writing parts needing no modification to glue (Hughes, 1990). Capture a closure's environment intentionally and minimally; accidental capture retains inputs, resources, and mutable references.

5. **[Recursion schemes](https://maartenfokkinga.github.io/utwente/mmf91m.pdf)**: Factor repetition into named folds and unfolds once, then plug in the varying ingredients (Meijer, Fokkinga & Paterson, 1991). Choose scheme and evaluation semantics together; whether `foldr` or a strict fold is valid depends on strictness, termination, and sharing.

6. **[Program calculation](https://www.cs.ox.ac.uk/people/jeremy.gibbons/publications/acmmpc-calcfp.pdf)**: Calculate cost without changing meaning: fuse traversals, deforest intermediates, memoize pure recurrences, or convert to tail recursion by equational laws (Gibbons, 2002). Memoization caches are rederivable, so their time-space trade is calculation, not state-untangling; strictness or sharing changes count only after observational equivalence is established, otherwise they reopen evaluation semantics.

7. **[The value of values](https://github.com/matthiasn/talk-transcripts/blob/master/Hickey_Rich/ValueOfValuesLong.md)**: Deliver raw facts and leave verdicts to callers; interpretation freezes someone else's judgment into data, where it drifts and poisons downstream judgment (Hickey, 2012).

> There cannot be any operational interface over a value that tries to encapsulate what it means, or your ability to do equality on it.

8. **[Essential and accidental state](https://curtclifton.net/papers/MoseleyMarks06a.pdf)**: Keep authoritative state only when user-supplied and essential; recompute derived data rather than storing it (Moseley & Marks, 2006).

9. **[Making illegal states unrepresentable](https://fsharpforfunandprofit.com/posts/designing-with-types-making-illegal-states-unrepresentable/)**: Model surviving variation and invariants in types after reduction, making illegal states unrepresentable (Wlaschin, 2013). When types cannot express an invariant, hide representation behind smart constructors; union types are the honest remainder, not the first resort.

10. **[Parse, don't validate](https://lexi-lambda.github.io/blog/2019/11/05/parse-don-t-validate/)**: Parse trust boundaries with one total parser returning refined types, replacing scattered validation (King, 2019; Momot, Bratus, Hallberg & Patterson, [LangSec](http://langsec.org/papers/langsec-cwes-secdev2016.pdf), 2016). Carry or reject what the representation cannot express; never half-consume adversarial or grammatically structured input.

11. **[Parametricity](https://people.mpi-sws.org/~dreyer/courses/tor/wadler.pdf)**: Generalize pure data functions as polymorphically as they honestly are; in the pure polymorphic lambda calculus, the type alone constrains implementations and proves a law every inhabitant satisfies (Wadler, 1989).

12. **[Type classes](https://degoes.net/articles/when-to-typeclass)**: Choose operations and laws first: type classes for lawful algebraic structure, plain functions, records, or modules for mere indirection, always the least powerful sufficient abstraction (De Goes, 2019). Effect interaction order is algebra semantics: state threaded through error differs from error threaded through state.

13. **[Functional core, imperative shell](https://www.destroyallsoftware.com/talks/boundaries)**: Execute `IO` in a thin imperative shell and decisions in a pure core (Bernhardt, 2012; Seemann, [Ports and Adapters](https://web.archive.org/web/2024/https://blog.ploeh.dk/2016/03/18/functional-architecture-is-ports-and-adapters/), 2016).

14. **[Dependency interpretation](https://fsharpforfunandprofit.com/posts/dependencies-4/)**: Inspectable, serializable, replayable, or auditable effects become instruction data interpreted at the edge (Wlaschin, 2020). Reify control flow too: replay requires defunctionalized or restricted continuations because opaque monadic closures cannot be serialized or resumed.

15. **[Resource](https://typelevel.org/cats-effect/docs/std/resource)**: Manage acquisition, use, and release as one composable structure (cats-effect Resource and [MonadCancel](https://typelevel.org/cats-effect/docs/typeclasses/monadcancel), n.d.). Run finalizers in reverse acquisition order on success, failure, and cancellation; cancellation is a first-class outcome distinct from error, and cleanup is uninterruptible where interruption would leak.

16. **[Composable memory transactions](https://www.microsoft.com/en-us/research/wp-content/uploads/2005/01/2005-ppopp-composable.pdf)**: Coordinate shared state deliberately through transactions, message passing, or atomic references, rather than inherited locking (Harris, Marlow, Peyton Jones & Herlihy, 2005). Bound transactions at invariants; purity makes retry safe, so modular blocking and choice compose where hand-wired conditions cannot.

17. **[Property-based testing](https://www.cs.tufts.edu/~nr/cs257/archive/john-hughes/quick.pdf)**: Write module laws as executable properties beside the code, hunt counterexamples, and specify what types cannot say; laws already proved by types or parametricity are free (Claessen & Hughes, 2000).
