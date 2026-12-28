---
"omniqa": patch
---

`omniqa write` could not write a new-account case on an environment whose API requests go out by OmniQA's own client (`api.mode: request`, the default off production) for a product that takes a sign-up from its own pages alone: the trial sign-up of `write_signup` was sent by that client, with no `Origin`, and refused (`403 … Invalid origin`), although a test's `signUp()` and a session make theirs through a page. The trial now goes through a page too, whatever the mode. Its line lists the cookies of that page, the one of its visit among them (`cookies visited, user`).
