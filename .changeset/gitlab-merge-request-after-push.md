---
"omniqa": patch
---

On GitLab a merge request asked right after the push of its branch is asked again where GitLab does not know the branch yet. GitLab answers a push before the branch is there for its API, and refused the merge request of a heal or a sync in that moment ("source_branch does not exist"), with the branch pushed and the run failed.
