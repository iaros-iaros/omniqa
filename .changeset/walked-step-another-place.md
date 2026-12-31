---
"omniqa": patch
---

Three more faults of `omniqa write` from the same real product: a walked step keeps its recording where the test has it at another place than the walk (after an assert the walk tried in other words first, or after a step only a later round walked; every step from there on was written unrecorded, and its first run asked the model at each), and the reviewer of a new test is told what the case's earlier rounds sent back (one round sent back two clicks that changed nothing, the next asked for those clicks, and the case's calls were spent). A reviewer that sends a test back names every step that must change in that one answer (one named the same fault at one step in round 1 and at another in round 2, and the third round ran out).
