---
"omniqa": patch
---

A GitLab job whose push is refused while `GITLAB_TOKEN` is not set in the job says so. GitLab's own refusal ("Access denied … the password was incorrect") reads as a wrong token, where a variable marked Protected only did not reach a branch that is not protected.
