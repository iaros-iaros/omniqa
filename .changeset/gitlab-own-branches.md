---
"omniqa": patch
---

On GitLab a push to a branch of OmniQA's own (`omniqa/…`) starts no pipeline. GitLab counts every file of a new branch as changed, so the branch a run pushed its heals to ran the tests again, and with a merge request shared by a run's groups it ran them on the first group's commit, where the others healed a second time. An existing project gets the rule with `omniqa init --force`.
