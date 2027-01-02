---
"omniqa": minor
---

`omniqa steps` makes steps functions of the steps the tests a project has already share: where two or more approved e2e tests of a tier have the same two or more steps in a row, word for word, the steps go into `tests/steps/<group>.ts` and each test calls them as `await agent.steps.<name>();`, as `omniqa write` does for a test it has just written. What the tests recorded moves with the steps, a new function's name is the one model call, and each changed test is run once with no model call before it is kept: tests that share nothing with each other are proved apart, and a group with a test that does not pass is put back as it was. `omniqa steps --dry-run` says what would be made and changes nothing; `--persist` commits the result.
