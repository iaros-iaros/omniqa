---
"omniqa": minor
---

`omniqa write` calls a steps function where a case's flow goes through its steps: the writer is shown the functions of `tests/steps/`, its session runs one in a single call, replayed from the function's recording with no model asked, and the test has `await agent.steps.<name>();` as one step. The fixer reads a test that has such a call and keeps it.
