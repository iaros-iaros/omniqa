---
"omniqa": minor
---

`omniqa write` makes a steps function: where the test it has just had approved has two or more steps in a row that an approved test has too, word for word, the steps go into `tests/steps/<group>.ts` and both tests call them as `await agent.steps.<name>();`. What the tests recorded moves with the steps, so no model plans one again, and each rewritten test is run once with no model call before it is kept: where one does not pass, every file stays as it was. A new test that shares only a part of a function has the function cut to that part, and the steps cut off go back into the tests that called it. `omniqa write --persist` also commits the recording of a steps function its session walked.
