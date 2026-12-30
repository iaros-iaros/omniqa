---
"omniqa": patch
---

`omniqa write` tells a test's reviewer which steps the first run could not repeat as the session had recorded them minutes before: a `do` planned again with what its replay missed, an `assert` verified again with its evidence as it was and as it is. Such a step asks a model on later runs too, and the reviewer saw only `passed, 16 model calls`: it now asks for a wording that repeats (a place alone where a list grows, a claim that names only the words that stay), so a test is approved once it runs from its recording. A device whose runs never replay is told nothing of it.
