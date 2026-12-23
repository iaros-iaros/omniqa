---
"omniqa": minor
---

`omniqa init` no longer asks for a test id attribute and has no `--test-id`, and the map `omniqa ingest` writes of a repository has no "Test ids" section: a recorded step keeps no test id. A map already written keeps its section until its repository's commit moves. `testIdAttribute` in `omniqa.config.ts` is still read where a project has it.
