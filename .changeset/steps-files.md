---
"omniqa": minor
---

Steps files: steps that several tests share are written once, as a function in a file of `tests/steps/`, and a test calls it as `await agent.steps.addToCart();`, with nothing imported. A function's steps are recorded once for every test that calls it, so the first test plans them and the others replay them, and a heal of one is the heal of all. A run names such a step by its function (`step 2 of addToCart`), and `--rerecord addToCart:2` records it anew.
