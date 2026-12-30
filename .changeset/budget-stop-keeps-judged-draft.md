---
"omniqa": patch
---

`omniqa write` stopped by its budget, or by a provider out of credit or out of reach, keeps the last draft the reviewer judged: a `test.fixme` under the reviewer's feedback, with its recording, for the next run to go on from. Before, the rounds that were paid for were thrown away, and the log said the case was stopped before its review. A written case named again by `--case` keeps its approved test, as before.
