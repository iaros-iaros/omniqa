---
"omniqa": minor
---

`omniqa init` reads the tests your team already has (`test_repos:`) whole, not only their titles, and offers the accounts they sign in with: who signs in is written as the suite writes it, the password stays a variable of `.env`, and an account the tests use on some environments only gets `environments: [prod]` in `.omniqa/test-accounts.yaml`, so OmniQA plans, crawls and signs in as it there alone. A flow that deletes an account is planned on a new account the test makes, as the team's tests do it; no password reaches the model.
