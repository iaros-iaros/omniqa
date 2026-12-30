---
"omniqa": patch
---

Five faults a real product's chat and checkout showed in `omniqa write`: an assert with a `timeout` records that a picture appeared also where the page shows it inside a control (a thumbnail in a button that opens it) and it was there by the time the assert first looked; a walk's steps stay recorded for `write_test` where the writer opened a session again after it (the test was written with no step recorded, and its first run asked the model at every one); a screenshot taken while the page goes elsewhere is taken again, where the driver's word for it ended the test; a quote the verifier put together from several places of the page is recorded as its parts, where nothing was recorded and every run asked the model; and what a failed step quotes of an element that lies over another is cut before an address's query, where a frame's address with its session's token was kept in `.omniqa/state.json`.
