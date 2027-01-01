---
"omniqa": patch
---

A changed test that is run on a further device alone says whose run moves its recordings. A step put into a test by hand, or taken out of it, leaves the steps after it at other places than their recordings, and the run of the first project moves them for every device. A run of another device alone (`omniqa test --project mobile`) found nothing at those steps' places and gave no reason: with `--max-calls 0` it stopped at `the model call limit of 0 was reached`, and with exploring on a model planned each of those steps again. Such a run now says it: `its words are recorded as step 2 on desktop, whose run moves that recording to this place: where the test was changed by hand, run it on desktop first`, as a note under the test where a model plans the step, in the step's failure where exploring is off, and in the line of a run at its call limit.
