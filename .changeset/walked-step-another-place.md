---
"omniqa": patch
---

Two more faults of `omniqa write` from the same real product: a walked step keeps its recording where the test has it at another place than the walk (after an assert the walk tried in other words first, or after a step only a later round walked; every step from there on was written unrecorded, and its first run asked the model at each), and the reviewer of a new test is told what the case's earlier rounds sent back (one round sent back two clicks that changed nothing, the next asked for those clicks, and the case's calls were spent).
