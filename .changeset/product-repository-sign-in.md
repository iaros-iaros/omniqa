---
"omniqa": patch
---

`omniqa init`, the knowledge build and `omniqa sync` no longer hang on a private product repository on a GitLab or GitHub server of its own: the product token goes to the server of the repository's url in `repos:` (it went to gitlab.com or github.com unless `gitHosts.<host>.url` was set), and a repository that asks for a sign-in stops the clone at once with a line naming the variable to set, where git used to wait for a username on the terminal until Ctrl-C.
