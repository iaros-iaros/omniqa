---
"omniqa": minor
---

Tests read their letters. `mailbox:` in `.omniqa/product.yaml` names a Mailpit server: each test gets an address of its own, `signUp` signs up at it, and the `mail` fixture waits for a letter, checks what it says, opens its link or types its code. The writer walks these steps in its session, and the planner plans the flows a letter proves (confirming an address, a code sign-in, a reset link) instead of leaving them out. Where your team's tests read Mailpit, the plan stage offers the same mailbox and writes its variables' names into `product.yaml` and `.env.example`.
