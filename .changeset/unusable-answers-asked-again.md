---
"omniqa": patch
---

One bad answer of a model no longer ends a test. An answer that came without content (an HTTP 200 from the provider with nothing in its message) ended the run it came in, and a writer's round with it: three first runs in a week on a real product. A call to an OpenAI-compatible API now asks again as after a 429, 2 s and 4 s apart and three tries in all, and what the empty answers cost is counted with the call. A step of a test whose model answered what it cannot use (cut off at the output limit at twice the room too, not JSON, not what the schema asks for) puts the same request once more; a second such answer fails the step as before. And a quote in which the verifier left words out (`Order 1042 … is on its way`, `[...]`) is matched by the words on both sides of the ellipsis: such a quote was on no page, so a replay found its recording stale and a first run paid the verifier again.
