---
"omniqa": patch
---

What a model takes to answer is no longer a test's time. A test's clock (`--timeout`, two minutes) stands still while a model is asked and goes on with what was left of it, so a first run that has to plan a step again, or a test of a `noReplay` group, is not ended by slow answers: the time measures what the product and the browser take. A model that never answers still ends the test (one call is off the clock for as long as the test's own timeout at the most), and the error then says that a model had not answered.
