---
"omniqa": patch
---

A step no longer clicks on behind a dialog its own click has closed. After each action the model that does a step is asked what comes next, with the page as it is then; it is now also told what the action took off the screen and put on it: the rows and the words that went and that came, and whether the element it acted on went with them. Told only that the screen had changed, it took a list of the page behind a closed picker for the picker's own and clicked that one's first item too. On a test's first run nobody reads such a click, and it broke the step after it.
