---- MODULE Counter ----
\* The runner's fixture (scripts/spec.test.ts): a counter that may reach 3, never 4.
EXTENDS Naturals
VARIABLE n
Init == n = 0
Next == n < 3 /\ n' = n + 1
Spec == Init /\ [][Next]_n
TypeOK == n \in 0..3
NeverFour == n /= 4
NeverTwo == n /= 2
====
