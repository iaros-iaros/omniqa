---
"omniqa": patch
---

`omniqa plan` no longer stops with "knowledge file crawl/… does not exist" after the knowledge build was run again with test accounts: the build then keeps a guest's pages in `crawl/guest/`, and a case the plan cited from the guest's crawl now cites the page where it is. The read of your team's tests sees the names of the variables a secret is built from (`` `${requireEnv('MAILPIT_USER')}:${requireEnv('MAILPIT_PASS')}` ``), so the mailbox the plan stage offers carries its sign-in.
