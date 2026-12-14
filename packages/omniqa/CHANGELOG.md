# omniqa

## 0.31.0

The first public release.

- OmniQA is an AI-first testing tool: point it at your product (the site, the repositories, the docs) and its agent interviews you, learns how the product works, plans the tests with you, writes them, runs them on its own runner and browser driver, and keeps the knowledge and the tests current as the product changes.
- Agentic end-to-end tests, whose steps are written the way a user acts, in desktop and mobile browsers, in Firefox and in native apps; deterministic API tests; visual tests that compare every page with its baseline.
- One line installs it on macOS and Linux: `curl -fsSL https://github.com/iaros-iaros/omniqa/releases/latest/download/install.sh | sh`. The download brings the Bun it runs on. `omniqa serve` also runs from the image `ghcr.io/iaros-iaros/omniqa`.
- Where to start: the [README](https://github.com/iaros-iaros/omniqa#readme), then [docs/install.md](https://github.com/iaros-iaros/omniqa/blob/main/docs/install.md); every command, file and switch is in [docs/reference.md](https://github.com/iaros-iaros/omniqa/blob/main/docs/reference.md).
