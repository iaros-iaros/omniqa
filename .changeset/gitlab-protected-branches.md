---
"omniqa": patch
---

The setup steps of a GitLab project say to protect each branch the tests run on and to keep Protect variable ticked: GitLab gives a protected variable only to a protected branch's pipelines, so on any other branch a run has neither its keys nor `GITLAB_TOKEN`. `omniqa init` lists it under To do, and the deploy setup's first step ends with it.
