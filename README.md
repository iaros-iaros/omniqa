<img width="1408" height="605" alt="OmniQA" src="docs/logo.webp" />

# OmniQA

OmniQA is an AI-first testing tool. Point it at your product (the site, the repositories, the docs) and its agent
interviews you, learns how the product works, plans the tests with you, writes them as plain-English tests on top of its
own browser driver (Chrome for Testing over the DevTools protocol), runs them on its own runner, and keeps the knowledge
and the tests current as the product changes.

- **Agentic tests.** Steps are written the way a user acts (`agent.do("click Add to cart")`); a model finds the element
  in a screenshot of the page, and code confirms it is really there at that point before acting, so there are no
  selectors to maintain. A step reaches into a frame of another site too (a payment provider's card field, an embedded
  sign-in). API tests stay deterministic.
- **Visual tests.** Every page of your sitemap, or of a list, captured whole on each browser project and compared with its
  baseline on the machine that runs them, at the times you set, on that machine or in Docker; a model judges each changed
  page, checks its own claims against the pixels, and boxes a defect red in a report where you accept the new look.
- **A product knowledge base.** Built from your code, your docs and the running product, reviewed by a second model,
  and used by every agent.
- **Self-maintaining.** A product change on GitHub or GitLab updates the knowledge and the affected tests; heals and
  fixes arrive as a commit or a merge request, each judged by a reviewer model. For functionality a change adds, OmniQA
  proposes tests and you choose which are written.
- **Web and native.** Desktop and mobile browsers through OmniQA's own driver on Chrome for Testing (phones by emulation,
  or the real Chrome of an Android device over adb), stock Firefox over WebDriver BiDi (optional), Safari on an iOS simulator,
  and iOS, Android, macOS and Linux apps through [agent-device](https://github.com/callstack/agent-device).
- **Your models.** Anthropic or any OpenAI-compatible provider (OpenRouter, a local server), with your own key; the model
  that runs the steps must read images.

A test OmniQA writes for the sample shop in `examples/shop`:

```ts
import { test, expect } from "omniqa/test";

test("cart-1: A guest adds a widget to the cart", { tag: ["@cart"] }, async ({ page, agent }) => {
  await page.goto("/");
  await agent.do("click the Add to cart button");
  await agent.assert("the cart shows 1 item");
  await expect(page).toHaveURL((url) => url.pathname === "/");
});
```

It lives in `tests/dev/e2e/cart.e2e.ts`: the folder says where it runs (`dev` or `prod`) and what kind of test it is, and
the tag is a group the planner named, which `omniqa test @cart` runs by itself.

Status: pre-release. Apache-2.0.

## How it works

1. **Interview** (`omniqa init`): your environments (dev and production, each the URL of a running instance, a local one
   included), repositories (their README and `docs/` markdown are read as documentation), further docs, the testing
   kinds (end-to-end always; API and visual tests if you choose them, there or later with `omniqa add api` or `omniqa add visual`),
   the devices they run on (a desktop browser window, a phone, or both), models, and anything else the agents should know. No test account is asked for: the plan stage looks for them in the
   repositories and the documentation and asks before it adds one.
2. **Test plan** (`omniqa plan`): a planner proposes suites and cases and gives each case one tag, its area (`@cart`), a
   reviewer checks them, you approve or adjust them on a page in your browser, where a case is unchecked, a tag
   renamed and a device taken off a case (again later with `omniqa plan review`). A case is an action and the product's
   reaction (`A guest adds a widget to the cart`); that a button is there is a step of such a case, never a case of its own,
   and wording or looks are never a case.
3. **Knowledge base** (`omniqa knowledge build`): a dissection of your code, a crawl of the running product with network
   capture, a map from screens and endpoints to code, and a product scheme that a reviewer approves.
4. **Test writer** (`omniqa write`): each planned case is walked once in a real browser, written as a test, run, and
   approved by the reviewer.
5. **Runs** (`omniqa test`): the recorded steps replay with zero model calls, and a model is asked only where a step fails: it
   finds the step's way again, and a reviewer decides whether that heals the test or the product broke. Set `replay: false`
   for agentic runs, where the model decides every step on every run (about 2 to 4 model calls per test).
6. **Maintenance** (`omniqa sync`): after a deploy, the suite runs on the deployed environment; failures reach the team channel and the
   fixer, which heals what only moved, rewrites what changed on purpose and reports what broke; the knowledge and the scheme are
   rewritten where the change lands; when a test changed (a healed step, a fixed test, a proposed case) everything lands in one commit or pull request, and a deploy that changed none opens nothing. A pull request that is still open takes the next deploys' changes too: one per branch, until it is merged. When the deploy added functionality no test
   covers, that pull request starts with the tests OmniQA proposes for it, as a list of boxes, and the channel gets one line with a
   link: untick what you do not want and tick the last box (on GitLab, start the manual job of the merge request's pipeline), and
   the chosen tests are written into that pull request ([reference](docs/reference.md#proposed-tests)).
7. **Ask** (`omniqa chat`, `omniqa coverage`, `omniqa scheme`): what is covered, what failed and why, in plain language; the
   product scheme as a page, each tier opening into its parts and each part into its pages, endpoints and tests.

## Requirements

- macOS or Linux, on an ARM or an x86-64 (Intel, AMD) processor (Windows through WSL 2, untested).
- git. Nothing else to install first: the download brings the [Bun](https://bun.com) OmniQA runs on.
- About 0.5 GB of disk for OmniQA and the Chrome for Testing build it pins.
- A model key: Anthropic (`ANTHROPIC_API_KEY`) or an OpenAI-compatible provider such as OpenRouter (`OPENROUTER_API_KEY`).
- Native apps, Safari on a simulator or Chrome on an Android device only: Xcode with its iOS platform, or the Android SDK ([docs/devices.md](docs/devices.md)).

## Install

```bash
curl -fsSL https://github.com/iaros-iaros/omniqa/releases/latest/download/install.sh | sh
omniqa install                         # the Chrome for Testing build OmniQA pins (Linux: --with-deps adds its libraries)
omniqa doctor                          # checks this machine; exit code 0 means ready
```

The first line puts the newest release in `~/.omniqa`, OmniQA with its Bun, and `~/.omniqa/bin` on your PATH: a line in
your shell's startup file, which it names and prints, to run once in the terminal you are in. The browser goes to
`~/.cache/omniqa/browsers`. Nothing else on the machine changes. `omniqa update` updates it. One version, another
folder, uninstalling, and running from a clone of this repository are in the [install guide](docs/install.md#2-install).

## Quickstart: the sample shop

The repository ships a small shop to try OmniQA on. The [install guide](docs/install.md#4-first-run-the-sample-shop)
walks through every step with the expected output; in short:

```bash
git clone https://github.com/iaros-iaros/omniqa.git ~/omniqa   # the shop lives in the repository
~/.omniqa/bun ~/omniqa/examples/shop/server.js                  # terminal 1: the shop on http://127.0.0.1:3000
```

```bash
omniqa init ~/shop-qa                       # terminal 2: creates the project folder and runs the interview (the guide lists the answers)
cd ~/shop-qa
cp .env.example .env                        # then put your model key and the demo account in .env
omniqa plan                                 # the test plan, its reviewer, your approval on a page in your browser
omniqa plan review                          # optional: the page again, to uncheck cases later
omniqa knowledge build                      # the knowledge base, about 14 to 33 model calls
omniqa write --priority P0 --budget 120     # write the P0 tests
omniqa test                                 # run them
omniqa coverage                             # what is covered, as a page in your browser (--tree: in the terminal)
omniqa scheme                               # the product scheme as a page in your browser
omniqa chat                                 # ask the QA agent anything about it
```

## Using it on your product

- **One folder per product**, usually a `qa/` folder in the product's repository or a repository of its own. It holds
  `omniqa.config.ts`, `.omniqa/` (product description, knowledge base, state), `tests/` (plan, tests, recordings), a
  `.env`, and a `README.md` about the product (what it is, its environments, a picture of how its parts connect) that
  OmniQA keeps current ([reference](docs/reference.md#project-readme)).
  `omniqa init` makes the folder a git repository when it is in none; add the remote where the tests will live.
- **All secrets in that folder's `.env`**: the model key, the test accounts, the git-host token. `omniqa init` gitignores
  it and writes `.env.example` with the names only; config files refer to secrets by name. In CI, the same names come
  from the CI's secret store.
- **Test accounts** live in `.omniqa/test-accounts.yaml`, each field as the name of a variable of `.env`. `omniqa init`
  looks for them in the repository and the documentation and asks before it adds one; add your own any time, then run
  `omniqa init` ([reference](docs/reference.md#test-accounts)). On an environment that allows mutations a test may
  change or delete what these accounts own.
- **Hosts the product links to** (a sign-in at an identity provider, an API on another domain) live in
  `.omniqa/approved-hosts.yaml`. OmniQA adds each host your pages link to or ask, switched off: say `tests: true` for
  one a test's steps may open ([reference](docs/reference.md#hosts-the-product-links-to)).
- **Environments** live in `.omniqa/product.yaml`. Each has a URL, a tier and a few switches:

  ```yaml
  environments:
    staging:
      url: https://staging.example.com
      tier: dev
    production:
      url: https://example.com
      tier: prod
      mutations: false      # read-only: browse and follow links, never fill forms or press buttons
      deny: [/checkout]     # pages and controls the agent must never touch
  ```

  | Switch | Default | Meaning |
  |---|---|---|
  | `explore` | `true` | The model may plan new steps and heal changed ones here. `false` replays recordings only. Not asked by `omniqa init`, and it has no say in a crawl. |
  | `replay` | `true` | `true`: replay recorded steps with zero model calls. `false`: agentic runs, every step decided by the model. Each device has its own: `{ desktop: false, mobile: true }`. |
  | `noReplay` | `[]` | Groups of tests, by tag (`["@paywall"]`), that the model walks on every run while the others replay: for results that are new each time, such as a chat's reply. |
  | `mutations` | `true` | `false` makes the environment read-only. |
  | `deny` | `[]` | URL and text patterns the agent refuses before acting. |
  | `cookies`, `localStorage` | `[]` | Set before every page: what turns off a modal that only shows now and then. A notice every visitor answers (cookies, an age to confirm) is a step of the test instead. |

  Fixes from a production run always arrive as a merge request, never as a direct commit.
- **CI**: `omniqa init` writes GitHub Actions workflows or GitLab jobs that run the tests when a push (on GitLab, a merge
  request) touches a test file, or by hand: a job per tier, which starts a job per test type, and for the e2e tests a job
  per group of tests, a test's first tag (`dev / @auth`, `dev / @cart`, `dev / api`), so a long suite is many short jobs and
  none stops with another. A failed job says why, as annotations and a job summary on GitHub, keeps its screenshots, report and
  transcripts as an artifact, and has its report's page as one file with its pictures in it. Optionally it publishes the scheme page on GitHub Pages or GitLab Pages. See
  [install guide §5.4](docs/install.md#54-ci).
- **Keeping current**: the product's deploy pipeline starts the deploy job `omniqa init` writes, one `curl` and no server; `omniqa sync --poll`
  on a schedule and `omniqa serve` for GitHub or GitLab webhooks are the other ways in ([reference](docs/reference.md#changelog-maintenance-omniqa-sync-omniqa-serve)).
- **Native apps**: add a project with a `platform` and an `app`; see [docs/devices.md](docs/devices.md).
- **Your editor**: `omniqa mcp` gives Claude Code, Cursor and other MCP clients the same tools
  ([reference](docs/reference.md#mcp)).

## Commands

| Command | Does |
|---|---|
| `omniqa init` | The interview, then the planning stages; run again, it resumes where it stopped. `--yes` writes defaults only; `--jobs` adds the CI job a project set up by an older OmniQA is missing. |
| `omniqa add api` | Turn on API tests left off at `omniqa init`. One command sets the kind, plans and writes its tests and writes its job into the CI files, asking before it replaces one you changed; safe to repeat. |
| `omniqa add visual` | Turn on visual tests: the setting, the pages file (your sitemap, or the pages you list), `.omniqa/visual/` in `.gitignore`, and where they run: this machine, or Docker ([install guide §5.5](docs/install.md#55-visual-tests-in-docker)). |
| `omniqa plan` | Build or revise the test plan, with its reviewer and your approval. `plan review` opens it as a page; `plan add` adds a case. |
| `omniqa knowledge build` | Build the knowledge base. `knowledge review` re-runs its reviewer. |
| `omniqa write` | Write tests for planned cases (`--suite`, `--case`, `--priority`, `--budget`); `--selected` writes the ones ticked on a pull request a deploy opened. |
| `omniqa steps` | Make steps functions of the steps your approved tests share: two or more tests with the same two or more steps in a row call one function in `tests/steps/`; each changed test is replayed once with no model call (`--dry-run` lists what it would make, `--persist` commits). |
| `omniqa test` | Run the tests: `omniqa test prod api @auth` takes a tier, kinds and tags as words (`--env`, `--replay`, `--max-calls`); `omniqa test visual` the visual tests. |
| `omniqa visual report` | The latest visual run's report of each project, served on this machine, where Accept takes a page's new look as its baseline. |
| `omniqa coverage` | What is covered and what is not, as a page in your browser (`--tree` for the terminal, `--md`, `--json`). |
| `omniqa scheme` | The product scheme as a page: the tiers, their parts, each part's pages, endpoints and tests; written with the README (`--no-open`). |
| `omniqa status` | Environments, tests, knowledge, plan, last runs (`--json`). |
| `omniqa install` | Download the Chrome for Testing build OmniQA pins (`--with-deps` adds its libraries on Linux). `install firefox` adds the optional Firefox. |
| `omniqa doctor` | Check the machine, or the project when run inside one; exit 1 lists the problems. |
| `omniqa ask`, `omniqa chat` | Ask the QA agent a question, or have a conversation. |
| `omniqa sync` | Apply a product change to the tests and the knowledge: after a deploy (`--suite`; `--to <sha> --env <env>` name another commit or environment), two commits (`--from <sha>`), or a poll (`--poll`). |
| `omniqa serve` | Listen for GitHub or GitLab change webhooks, and run the visual tests on their schedule with a Slack message after each run; in Docker, `docker compose -f .omniqa/serve/compose.yaml up -d`. |
| `omniqa mcp` | Serve OmniQA's tools to an IDE agent over stdio. |
| `omniqa generate`, `ingest`, `crawl`, `index` | Single steps on their own: a quick suite outside the plan, a repository map, a crawl, the search index. |
| `omniqa migrate` | Move a project written for the Playwright runner to OmniQA's own (`.ts` import extensions, types from `omniqa/test`, no `playwright.config.ts`). |

`omniqa <command> --help` shows every flag; [docs/reference.md](docs/reference.md) explains each in full.

## Cost

Measured with Sonnet 5.5 for every role and Opus 5.5 as the reviewer, at roughly 1 to 2 cents per model call (through OpenRouter `omniqa init` now suggests Kimi K3.1 Pro for every role but the executor, on DeepSeek's latest Flash, and the reviewer: a setup whose cost no run has measured yet):

| Step | Model calls |
|---|---|
| Test plan | 9 to 14 |
| Knowledge base | 14 to 33 |
| Writing one e2e test / one API test | 17 to 52, about 40 on most products (10 to 26 on the sample shop) / 5 to 10 |
| One run, its recordings replayed (the default) | 0 |
| One agentic run (`replay: false`), per e2e test | about 2 to 4 |
| One product change through `omniqa sync` | 20 to 30 |

A 50-case suite costs about $20 to $45 to set up. Budgets (`--budget`, `--max-calls`) stop any command cleanly.
[Install guide §6](docs/install.md#6-models-and-cost) explains how to switch a role to another model.

## For AI agents

If you are an agent installing or operating OmniQA for a user:

- Follow [docs/install.md](docs/install.md) literally; `scripts/smoke-install.sh` exercises both of its paths, the download and the repository.
- Never ask for, print or write secret values. The user puts them in the project's `.env`; you only ever name the
  variables.
- `omniqa doctor` exits 0 when ready and 1 with a list of problems. `omniqa status --json` and `omniqa coverage --json`
  give machine-readable state.
- `omniqa init` is interactive. Pipe an answers file (every prompt but an environment's url has a default), or use `omniqa init --yes` with
  `--name`, `--url`, `--provider`, `--model` and the other flags in `omniqa init --help`.
- Model calls cost money. Pass `--budget` or `--max-calls`, and only explore or write on an environment the user
  configured for it.
- `omniqa mcp` exposes the same tools over MCP if your client supports it.

If you are changing OmniQA's own code, read [AGENTS.md](AGENTS.md) first.

## Documentation

| Document | For |
|---|---|
| [docs/install.md](docs/install.md) | Installing, the first run on the sample shop, your own product, cost, troubleshooting, security |
| [docs/reference.md](docs/reference.md) | Every command, file and switch in detail |
| [docs/devices.md](docs/devices.md) | Native apps and mobile web on real engines (Chrome on Android, Safari on a simulator): local simulators and emulators, a remote device host, device clouds, the CI recipe |
| [AGENTS.md](AGENTS.md) | Working on OmniQA's code |
| [DEPENDENCIES.md](DEPENDENCIES.md) | The dependency policy and why each dependency exists |

## Develop

```bash
./install.sh    # Bun 1.4.5 or later: the dependencies, the build, the pinned Chrome for Testing, bin/omniqa
bun run check   # build, lint and every test; no API key needed
```

## License

Apache-2.0. See [LICENSE](LICENSE), [NOTICE](NOTICE) and [DEPENDENCIES.md](DEPENDENCIES.md).
