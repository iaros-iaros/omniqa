---
"omniqa": patch
---

A test changed by hand keeps its recordings. A recording is kept under its step's place in the test and the step's words, so a step put into a test, taken out of it or moved left every step after it without its recording: with exploring off the test failed there, and with it on a model planned each of those steps again. The run now finds such a step's words where they were recorded, moves that recording to the step's place and the ones behind it as far, and says so under the test (`moved step 3 ("add the lamp to the cart") on desktop: it was recorded as step 2, and the 4 recordings after it moved with it; no model was asked`). A step that was put in is still planned, as any new step is, and the recording of a step that was taken out stays in the file.
