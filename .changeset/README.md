# Changesets

Run `bun run changeset` to describe a change users see; on `main`, CI keeps the pull request that bumps the versions, and
merging it releases OmniQA. The seven packages share one version, so any changeset makes a release; name `omniqa` in it,
since its changelog entry is the release's notes.
