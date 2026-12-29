---
"omniqa": patch
---

A scroll moves the pane in the middle of the screen on a page that holds its own scroll still (an app's shell: a chat's messages over its box, a dialog's text). The wheel was turned where the last click had left the pointer, on the send button under a chat's messages, and moved nothing; and the executor was told `nothing more to scroll` of such a page, or `can scroll down` of one that is a few pixels taller than a screen it cannot move on. A step that scrolled a chat up cost five to eight model calls and recorded scrolls that did nothing.
