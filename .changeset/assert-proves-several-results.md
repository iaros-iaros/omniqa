---
"omniqa": patch
---

An assert with a `timeout` whose claim counts its results (`four new pictures appeared in the gallery`) records that so many came (`appeared: 4 × img picture`), and a later run waits for all of them with no model call. Until now the verifier was told to name no place for a result that is in more than one, so nothing was recorded, the writer ended such a case without a test and every run asked the model.
