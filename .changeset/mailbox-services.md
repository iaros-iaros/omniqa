---
"omniqa": minor
---

A mailbox names its service. `mailbox:` in `.omniqa/product.yaml` takes `service: mailpit`, `mailhog`, `mailosaur` or `mailtrap`, each with the keys the service's own pages name (Mailosaur's server and API key, Mailtrap's inbox and API token), and `service: custom` reads any other service through `.omniqa/mailbox.ts`, a file of yours that returns a test's letters. A line without `service` is Mailpit's, as 0.36.0 wrote it. Where your team's tests read one of the four, the plan stage offers the same mailbox; for another, it prints the two steps that read it.
