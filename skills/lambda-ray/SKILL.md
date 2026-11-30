---
name: lambda-ray
disable-model-invocation: true
description: "Write programs that stay compositional, total, testable, and operationally transparent. Use when designing functional cores, drawing purity boundaries, modeling domains, choosing evaluation order, or auditing a module for hidden effects, accidental state, illegal states, untestable branching, or resource leaks."
---

# Lambda Ray

lambda-ray is a doctrine lens for writing functional programs that stay composable, total, testable, and operationally transparent, ordered as 17 numbered moments from the computational kernel through data and boundaries to proof. A skill compresses doctrine into decisive form; it does not replace the linked sources. Two design clusters must be decided together rather than ordered: evaluation order, recursion shape, and termination interact as one semantics, while abstraction shape and reification interact as one decision.

## Kernel

1. **[Referential transparency](https://wiki.haskell.org/Referential_transparency)**: grep the decision core for hidden inputs (`now`, `random`, env, file reads) and make each an explicit argument; judge purity by caller-visible behavior, so unobservable local mutation is lawful; pick the equality substitution assumes, since IEEE floating point violates reflexivity. Passes when any core function called twice with the same arguments returns the same result, and every surviving hidden input carries its caller's guarantee (Strachey, 1967; Chiusano & Bjarnason, 2014).
   > [...] we need to know nothing about the sub-expression in order to be sure that replacing it by an equal sub-expression will produce an equal result. [...] the only thing we need to know about the sub-expression is its value.
2. **[Lazy evaluation](https://wiki.haskell.org/Lazy_evaluation)**: decide strictness, laziness, sharing, and forcing depth as one semantic package per data boundary, since [laziness is the glue](https://www.cse.chalmers.se/~rjmh/Papers/whyfp.pdf) that lets small functions compose, while thunked space cost is yours to force deliberately (Hughes, 1990; Wadler et al., 1998). Passes when you can state for each boundary type whether it is strict or lazy and what forces it.
3. **[Total functional programming](https://www.sciencedirect.com/science/article/pii/S1571066104008895)**: eliminate partial functions; every function yields a result for every inhabitant of its type, with `data` finite and `codata` potentially infinite as the type-level distinction (Turner, 2004). Passes when every `head`, `!!`, `fromJust` and partial pattern either became total or now returns a sum type, and each survivor names its caller's guarantee.
4. **[Higher-order functions](https://www.cse.chalmers.se/~rjmh/Papers/whyfp.pdf)**: compose behavior as values and keep closure capture deliberate and minimal, because accidental capture extends input, resource, and mutable lifetimes (Hughes, 1990). Passes when every closure's capture list can be read off and justified.
5. **[Recursion schemes](https://maartenfokkinga.github.io/utwente/mmf91m.pdf)**: express recursion as library schemes (fold/unfold) that extract shape and admit only varying parts; choosing the scheme is choosing the recursion shape, so it depends on evaluation semantics (Meijer, Fokkinga & Paterson, 1991). Passes when hand-rolled recursion survives only where fusion or strictness rulings demand it.
6. **[Program calculation](https://www.cs.ox.ac.uk/jeremy.gibbons/publications/calculation.pdf)**: optimize only by meaning-preserving laws (fusion, deforestation, memoize-and-share, tail form); strictness rewrites that change termination are semantics, not calculation (Gibbons, 2002). Passes when every transformation cites its law or is documented as a deliberate termination change.

## Data

7. **[The value of values](https://www.infoq.com/presentations/Value-Values/)**: deliver raw facts as values and never an interpretation; interpretive layers must recompute because interpretation is a second computation that drifts, and a module that only interprets data is itself an interpretation (Hickey, 2012). Passes when everything the module emits either is a raw fact or is recomputed from one on demand.
   > The interface is the encapsulation of the meaning. [...] I can encapsulate what it means. I can't do that with data. I need the actual value.
8. **[Essential and accidental state](http://curtclifton.net/papers/MoseleyMarks06a.pdf)**: keep only user-input-derived essential state; recompute derived data and never cache it as authority (Moseley & Marks, 2006). Passes when every mutable cell traces back to a user input.
9. **[Making illegal states unrepresentable](https://fsharpforfunandprofit.com/posts/designing-with-types-making-illegal-states-unrepresentable/)**: reduce the state space first; reach for a union type only as the honest remainder after reduction (Wlaschin, 2013). Passes when no value in the domain model can be constructed that the business rules forbid.
10. **[Parse, don't validate](https://lexi-lambda.github.io/blog/2019/11/05/parse-don-t-validate/)** ([LangSec](http://langsec.org/)): parse untrusted input once at the boundary into precise types carried as evidence. Passes when no inner function re-checks what the boundary already proved.
11. **[Parametricity](https://people.mpi-sws.org/~dreyer/tor/papers/wadler.pdf)**: the more polymorphic the signature, the less the implementation can secretly do, so theorems come for free from the type itself (Wadler, 1989). Passes when every signature is as general as its implementation allows.
12. **[Type classes](https://degoes.net/articles/least-power)**: design abstractions as algebras and take the least powerful one that serves, since Applicative reaching means Monad not needed; the order of effect composition is decided here (De Goes, 2019). Passes when no abstraction carries power its consumers never use.

## Boundary

13. **[Functional core, imperative shell](https://www.destroyallsoftware.com/screencasts/catalog/functional-core-imperative-shell)**: push side effects to a thin shell and keep every decision inside the pure kernel (Bernhardt, 2012). Passes when the shell contains no branching logic a test would want to pin down.
14. **[Dependency interpretation](https://fsharpforfunandprofit.com/posts/dependencies/)**: reify effects as data when they need inspection, serialization, replay, or audit; control flow reified likewise, since continuations are opaque closures unless defunctionalized (Wlaschin, 2020). Passes when every effect a test or operator must observe exists as a value.
15. **[Resource](https://typelevel.org/cats-effect/docs/std/resource)**: acquire, use, and release resources with finalizers in reverse order of acquisition, uninterruptible cleanup, and cancellation as a first-class outcome. Passes when no exception or cancellation path can leak a handle.
16. **[Composable memory transactions](https://hackage.haskell.org/package/stm)**: coordinate shared mutable state only inside composable transactions with `retry`/`orElse` composition (Harris et al., 2005). Passes when no shared mutable cell is touched outside a transaction.

## Proof

17. **[Property-based testing](https://www.cs.tufts.edu/~nr/cs257/archive/john-hughes/quick.pdf)**: write module laws as executable properties and let machines hunt the smallest counterexample (Claessen & Hughes, 2000). Passes when every law stated in moments above exists as a running property or a named gap.
