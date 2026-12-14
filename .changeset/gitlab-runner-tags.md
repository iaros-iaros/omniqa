---
"omniqa": minor
---

`omniqa init` asks a project on GitLab the tags of its runners (`--runner-tags team_runner,docker` with `--yes`; none by default) and writes them as `tags:` on every job a runner takes. On a GitLab whose runners take no job without a tag, the jobs init wrote waited and never started. `omniqa init --force` asks a project that has its CI files, and writes them again.
