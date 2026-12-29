---
"omniqa": patch
---

A replayed test wrote a chat's next message a second after the last one, while the reply to that one was still being written. A product that takes no Enter meanwhile kept the message in its box, the step passed on what the reply changed on the page, and the test failed steps later on a result that never came. A step that is planned now notes of an action that the page had finished what it was doing (more moved on it after an earlier action than before, typing dots or a loader, and no more did by then), and a replay waits before such an action until no more moves on the page than before, three minutes at most; a page that has not finished by then is acted on all the same, with a `note` under the test. An action without the note is done at once, as it was: a test gets its notes when it is written again or a step of it heals.
