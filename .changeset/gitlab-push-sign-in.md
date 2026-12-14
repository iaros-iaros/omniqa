---
"omniqa": patch
---

A GitLab job's push signs in with `GITLAB_TOKEN` on every runner. A runner that rewrites the urls of its server into the job token's (GitLab Runner 19 does, through the git config it includes) sent the push of a heal, a sync or the tests `omniqa write` wrote with the job token, and GitLab refused it: "You are not allowed to push code to this project". The push url of the CI files `omniqa init` writes now names its own user, which that rewrite leaves alone. A project that has its CI files gets the lines when `omniqa init --force` writes them again.
