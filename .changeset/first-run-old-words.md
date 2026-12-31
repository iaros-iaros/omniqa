---
"omniqa": patch
---

An assert that waits no longer passes on an earlier result that stood on the page before its step. Where the model that checks it quotes only words the page showed before the step, and nothing new came where it points, that look counts as no result, and the model is told which words stood there before it looks again. A test's first run on a page that keeps earlier results (a gallery, a chat) had passed on the result of the run before and recorded its words as the proof.
