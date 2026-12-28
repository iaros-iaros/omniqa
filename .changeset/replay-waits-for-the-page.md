---
"omniqa": patch
---

A replayed test acted on a page the moment it opened, before the page was done opening. A layer that comes with the page's data and goes at any click (a hint over a chat) was closed by the first click of the person, or of the walk, that recorded the test; on a replay it came after that click and lay over the next step's button until the click ran out of time (`… intercepts pointer events`). Before its first action on a page that has just opened (after `page.goto`, after a click that leads to another address) a replay now waits until the page's first requests are answered and nothing new has come on its screen for half a second, `missTimeout` (5 s) at most: half a second on a page that stands still, no model call, and no change to a test or a recording.
