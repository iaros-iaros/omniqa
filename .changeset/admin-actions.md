---
"omniqa": minor
---

An e2e test can have the product's admin act between a user's steps: `await admin("add subscription", { tier: "pro" })` runs an action of the project's `.omniqa/admin.ts` through the admin API, on the account the test signed up, and `logIn(member)` signs that account in again. The writer walks and writes these steps, the planner plans the flows an action allows, and where the team's tests have an admin helper the plan stage offers to port it to `.omniqa/admin.ts`, a draft to read before a test runs it.
