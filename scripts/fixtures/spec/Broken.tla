---- MODULE Broken ----
\* The runner's fixture (scripts/spec.test.ts): a counter that reaches 2, against an invariant that says it never does.
EXTENDS Naturals
VARIABLE n
Init == n = 0
Next == n < 3 /\ n' = n + 1
Spec == Init /\ [][Next]_n
NeverTwo == n /= 2
====
