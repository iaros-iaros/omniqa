---
"omniqa": patch
---

An assert's quote that differs from the page only by white space is found. A page's text has a space wherever two pieces of its markup meet, also inside what a user reads as one word: a price written as `$399` and `.99` is `$399 .99` there and `$399.99` in the screenshot. A verifier that found such a claim to hold quoted the price as it reads, so the run said `nothing recorded for step 15 … the page says "Lifetime $999.99 $399.99 once" neither in its text nor in its table` and every later run asked the model. Such a quote is now recorded, alone and as a part of several, and a replay finds it with no model, also on a device whose page writes the words in one piece.
