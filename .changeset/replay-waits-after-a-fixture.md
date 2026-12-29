---
"omniqa": patch
---

A replayed test typed a chat's next message right after `signUp()`, which loads the page again at its own address. The page put another message box in the place of its first a tenth of a second later, at about the moment the replay typed: a message that went into the first box was gone, the send button with it, and the step was planned by a model. A replay gave a page the time to come up only at another address than its last action began on. The first action after `signUp()`, `logIn()`, `admin()` or a step of `mail` now waits for the page as well: until its first requests are answered and nothing new has come on its screen for half a second, `missTimeout` at most. How much moved on the page before such a step says nothing of the page after it: an action recorded once the page had finished is not held back by it, and a step that is planned notes nothing of it.
