# Install OmniQA

This guide takes a machine with git to a working OmniQA: installed by one line, checked by `omniqa doctor`, tried on the
sample shop that ships in `examples/shop` (an interview, a reviewed test plan, a knowledge base, P0 tests written by the
agent and passing on replay), then pointed at your own product. `scripts/smoke-install.sh` follows section 2 on a download
built from a fresh clone.

## 1. Requirements

- **macOS or Linux**, on an ARM or an x86-64 (Intel, AMD) processor. Windows: use WSL 2 (untested); native mobile apps from a
  Windows host run on a remote host or a device cloud ([devices.md](devices.md)).
- **git**, and `curl` and `tar` for the install (a Mac has them; a bare Linux image may lack `curl`). Nothing else: the
  download brings the [Bun](https://bun.com) OmniQA runs on, so the machine needs no Node, no npm and no Bun of its own.
- On Linux, a system with glibc (Debian, Ubuntu, Fedora; not Alpine); on x86-64, a processor with AVX2 (section 7 when the
  install says OmniQA does not start).
- About **0.5 GB of disk**: OmniQA (in `~/.omniqa`) and the Chrome for Testing build it pins (in `~/.cache/omniqa/browsers`).
- **A model key**: Anthropic's (`ANTHROPIC_API_KEY`), or any OpenAI-compatible provider's, provided the executor's model
  reads images (section 6). This guide uses OpenRouter (`OPENROUTER_API_KEY`), which reaches Kimi K3.1 Pro, DeepSeek Flash and Opus 5.5: the
  interview's provider question takes `3` for it (`1`, Anthropic, is the default).
- For native apps and the real mobile engines only: Xcode with its iOS platform (iOS apps and Safari, on a Mac) or the Android SDK with an emulator or a device (Android apps and Chrome) ([devices.md](devices.md)).

## 2. Install

```bash
curl -fsSL https://github.com/iaros-iaros/omniqa/releases/latest/download/install.sh | sh
omniqa install
omniqa --version
```

The first line downloads the newest release for this machine (OmniQA and its Bun, about 50 MB), starts it once and puts it
in `~/.omniqa`. It then puts `~/.omniqa/bin` on your PATH, which holds `omniqa` and `agent-device` (the device engine
OmniQA pins: `agent-device doctor` checks a machine for native apps): a line at the end of `~/.zshrc`, or of `~/.bashrc`
(`~/.bash_profile` on a Mac) for bash. It names the file and prints the line, to run once in the terminal you are in; for
another shell it prints the line to add. Nothing else on the machine changes.

`omniqa install` downloads the Chrome for Testing build OmniQA pins into `~/.cache/omniqa/browsers`; on a fresh Linux
machine or in CI, `omniqa install --with-deps` also installs the system libraries Chrome needs (through `sudo apt-get`). A
project on a Firefox descriptor (`device: "Desktop Firefox"`, the optional gecko tier) also needs `omniqa install firefox`,
which downloads the Firefox release OmniQA pins from Mozilla's archive (`omniqa install firefox --with-deps` for its
libraries on Linux).

- **Another folder**: `OMNIQA_INSTALL=<folder>` in front of `sh` (`… | OMNIQA_INSTALL=/opt/omniqa sh`). A folder that
  holds something other than an OmniQA is left alone, `~/.omniqa` too.
- **One version**: `releases/download/v<version>/install.sh` in place of `releases/latest/download/install.sh` installs
  that release.
- **A private copy of the repository** answers the line with a 404: its files need a login, which
  [gh](https://cli.github.com) has. `gh release download --repo <owner>/<repository> --pattern install.sh --output - | sh`
  does the same there.

Check the machine, from any folder that is not an OmniQA project:

```bash
cd ~ && omniqa doctor
```

On a Mac:

```
ok  bun 1.4.5
ok  omniqa <version> (/Users/you/.omniqa/packages/omniqa)
ok  chrome 156.0.8078.4 installed and starts (Chrome for Testing, the browser the tests run on)
ok  git version 2.54.0 (Apple Git-157)
--  native apps (optional, agent-device): iOS simulators need Xcode with its iOS platform (xcodebuild -downloadPlatform iOS), Android emulators the Android SDK with adb; a device project's omniqa doctor checks them (docs/devices.md)
--  model key: the default config (omniqa init --yes) reads ANTHROPIC_API_KEY; the interview takes another provider and name (OpenRouter: OPENROUTER_API_KEY in docs/install.md); its value goes in the project's .env
no problems
no omniqa.config.ts here: run omniqa init here to start a project
```

`ok` is a passed check, `!!` a problem (the command exits 1 and says how to fix it), `--` information.

### Update

```bash
omniqa update
```

It says `omniqa 0.35.0 is the latest` when yours is the newest release. Otherwise it says `omniqa 0.34.0 → 0.35.0` and runs
the newest release's installer on the folder your OmniQA is installed in, as the install line does: it replaces what the
earlier install put there, after the new OmniQA has started once on the machine. An install from before `omniqa update`
takes the install line once more. A new OmniQA may pin a new Chrome: `omniqa doctor` says so, and `omniqa install` fetches it.

An OmniQA from npm (0.28 or earlier) is another install, which gets no new version: `npm uninstall -g omniqa` removes it,
and `omniqa init --force` in a project writes again the CI files and `.mcp.json`, which named npm.

### Uninstall

1. `rm -rf ~/.omniqa`, and the `# omniqa` line with the `export PATH` line under it in `~/.zshrc`, `~/.bashrc` or
   `~/.bash_profile`.
2. In each project folder, `node_modules/omniqa` is a link to the installed package (gitignored): `rm -rf node_modules` there.
3. The Chrome for Testing build is in `~/.cache/omniqa/browsers`: delete that folder.
4. If you tested native apps: agent-device keeps its state in `~/.agent-device`.

### From the repository

To work on OmniQA, or to run a commit that is not released, install from a clone instead. The clone brings no Bun: it runs
on the machine's, [Bun](https://bun.com) 1.4.5 or later (`bun --version`; `bun upgrade` takes the newest):

```bash
git clone https://github.com/iaros-iaros/omniqa.git ~/omniqa
~/omniqa/install.sh                      # bun install, the build, the pinned Chrome, bin/omniqa
export PATH="$HOME/omniqa/bin:$PATH"     # add it to ~/.zshrc or ~/.bashrc
```

`install.sh` installs the workspace with Bun (`--frozen-lockfile`), builds it, runs `omniqa install` and makes
`~/omniqa/bin/omniqa` and `~/omniqa/bin/agent-device`; `--with-deps` adds Chrome's system libraries on Linux. Nothing outside the
clone changes except Bun's cache and `~/.cache/omniqa/browsers`, so there is nothing else to undo. Update with
`cd ~/omniqa && git pull && ./install.sh` (`omniqa doctor` says so when the build is older than the sources); uninstall by
removing the PATH line and the clone. `scripts/smoke-install.sh` follows this path on a fresh clone, then builds this
machine's download from it (`scripts/build-release.sh <folder> --host`) and follows the path of the one line.

## 3. One project folder per product

OmniQA keeps everything it knows about one product in one folder: `omniqa.config.ts`, `.omniqa/product.yaml`, the knowledge
base under `.omniqa/knowledge`, `tests/` with the plan, the tests and their recordings, and `.omniqa/state.json`. Use one
folder per product: usually a `qa/` folder in the product's repository, or a repository of its own for QA.

Secrets live in **one file**, the folder's `.env`: the model key, the accounts' fields, the git host's token, the webhook
secret, the device proxy's token, `PRODUCT_REPO_TOKEN` for a private product repository, `TEST_REPO_TOKEN` for your team's
tests over https where that token does not read them, and `SLACK_WEBHOOK_URL` for the notifications after a deploy
(section 5.4). `omniqa init` gitignores `.env` and writes `.env.example` with the names only; commit
`.env.example`, never `.env`. The config and `product.yaml` hold names only (`apiKeyEnv: "OPENROUTER_API_KEY"`,
`password: $OMNIQA_DEMO_PASSWORD`). CI reads the same names from its secret store (section 5.4).

Besides its own files, `omniqa init` gives the folder a `package.json` with `"type": "module"` when it has none (the config
and the tests are ES modules) and `node_modules/omniqa`, a link to the OmniQA you run (gitignored). Any `omniqa` command in the
folder makes the link again when it is missing or points at another OmniQA than the one that runs, so a fresh checkout in CI
needs no step for it.
A folder in no git repository gets one (`git init` on `main`, or your `init.defaultBranch`) with nothing committed: commit what init wrote
and add the remote where the tests will live (`git remote add origin <url>`). A `qa/` folder of the product's repository belongs to that
repository.

## 4. First run: the sample shop

The shop in `examples/shop` is a small store on `node:http`: a home page with a cart button, an about page, a login form, a
JSON API ([examples/shop/README.md](../examples/shop/README.md)). It is also the shop OmniQA's own test suite runs against.

### 4.1 Start the shop

The shop lives in the repository; without a clone from section 2, fetch one for it (nothing to build):
`git clone https://github.com/iaros-iaros/omniqa.git ~/omniqa`. Then, in a terminal of its own, on the Bun your OmniQA
brought (from a clone, plain `bun`):

```bash
~/.omniqa/bun ~/omniqa/examples/shop/server.js
```

It prints `Shop on http://127.0.0.1:3000 (demo account demo@shop.test / demo-password; Ctrl-C stops it)` and keeps running.
`PORT=3001 ~/.omniqa/bun ~/omniqa/examples/shop/server.js` takes another port (then use that url below).

### 4.2 The interview

In another terminal:

```bash
omniqa init ~/shop-qa    # creates the folder; cd ~/shop-qa once init is done
```

`omniqa init` asks in seven numbered parts (Product, Environments, Sources, CI, What to test, Models, Last details). Each
question is a block: its title, a line on what the answer is for, the choices in a column, then the line you type on, `›`,
with the answer Enter takes in brackets (the url has none, it is asked until one is given):

```text
  Allow mutations?  mutations
    y  the agent may also fill, select, press and click: data changes here
    n  read-only: the agent may navigate, scroll and follow links, never fill, select, press or
       click buttons
  › [y]
```

| Question | Answer |
|---|---|
| `Product name` `[shop-qa]` | `Shop` |
| `Environment 1 name` `[staging]` | `local` |
| `URL` | `http://127.0.0.1:3000` |
| `Tier` `[dev]` | Enter |
| `Allow mutations?` `[y]` | Enter |
| `Environment 2 name` | Enter |
| `Repositories` | Enter |
| `Tests you already have (separate repo)` | Enter |
| `Documentation` | `../omniqa/examples/shop/README.md`, then Enter |
| `CI of this project's repository` `[github]` | Enter |
| `Publish the scheme page on GitHub Pages?` `[n]` | Enter |
| `Testing kinds` `[1]` | `2` |
| `Devices of the e2e tests` `[1]` | Enter |
| `Native apps` `[none]` | Enter |
| `Model provider` `[1]` | `3` |
| `Model and effort of each role`: `default` `[moonshotai/kimi-k3.1-pro high]` | Enter |
| `executor` `[~deepseek/deepseek-flash-latest high]` | Enter |
| `reviewer` `[anthropic/claude-opus-5.5 high]` | Enter |
| `writer`, `analyst`, `chat` | Enter, Enter, Enter |
| `Anything else the agents should know?` | Enter |

Each role's line says what the role does and shows the model and the effort Enter writes. Through OpenRouter that is Kimi K3.1
Pro at effort `high` for every role but two: the executor on DeepSeek's latest Flash at `high` (`~deepseek/deepseek-flash-latest`, a
name that moves to each new release of DeepSeek's Flash line; section 6 says how to hold it on one) and the reviewer on Opus 5.5 at `high`. Type another model, an
effort after it, or both to change a role; a role answered like the default model is left out and falls back to it.

With Anthropic's API instead of OpenRouter: Enter at the provider (`1`; the key is `ANTHROPIC_API_KEY`, and it holds an
Anthropic API key: an OpenRouter key there is refused with HTTP 401) and Enter at every model question (`claude-sonnet-5-5 high`,
the executor `claude-sonnet-5-5 medium`, since it decides one action or one verdict a call, and the reviewer `claude-opus-5-5 high`). With OpenAI's: `2` (`OPENAI_API_KEY`;
`gpt-6.1-sol high`, the executor at `medium`, the reviewer `gpt-6-astra high`).
Another OpenAI-compatible API, `4`, asks for its base url, the name of the env var that holds its key, and the model.

The executor and the verifier read a screenshot of the page with every call, so the executor's model must read images: both
answers above do. A model that reads no images fails the first step, naming the model.

`Devices of the e2e tests` asks where the e2e tests run: `1` a desktop browser window, `2` a phone (the iPhone 17, emulated on
the pinned Chrome), `3` both. Each device is a project of `omniqa.config.ts`, every planned case runs on the devices
answered, and with both the plan's page takes a device off a case (each device's name is a toggle under the case), a
new test is run on each device before it is kept (the second replays the first one's recording, and a model is asked only
where a step does not fit there, which is recorded as that device's own) and the API tests still run once. With visual
tests, the devices their pages are captured on are asked apart, after the pages.

The documentation answer is the shop's README, relative to `~/shop-qa`; the planner reads it with the pages it crawls.
The interview asks for no account: the plan stage finds the shop's in that README and asks before it adds it (4.4).

`omniqa init` writes the files and waits for the key:

```
  Model key
  Make a key at openrouter.ai/keys and add this line to .env (cp .env.example .env makes one). Then
  press Enter; Ctrl-D stops here.
    OPENROUTER_API_KEY=<your key>
  ›
```

Press Ctrl-D: this guide takes the stages one at a time, with a smaller budget for the writer. `omniqa init` stops with
`stage plan needs OPENROUTER_API_KEY in .env …; set it and run omniqa init again`, and a later `omniqa init` resumes there.
(With the key in `.env`, Enter would take `omniqa init` through every stage in one go: the plan, your approval, the knowledge
base, the review page and the test writer on every dev-tier case with a budget that covers the worst case (480 model calls a case, three rounds at their cap of 160);
prod cases are offered first, on the environment the writer would walk them on, and a `n` ends with the
`omniqa write` command that writes them.)

Among the files is `README.md`, about the shop rather than OmniQA: what it is, its environments and a picture of how its
parts connect; `omniqa scheme` opens the same scheme as a page, where each tier opens into its parts and each part into its
pages, endpoints and tests (the coverage lives in `tests/coverage.md` and `omniqa coverage`). Until the knowledge base exists, the
sections say which command fills them in; from then on every knowledge build, write, test and sync keeps them current.
Write your own notes above or below the block; OmniQA rewrites only what is between the `omniqa:begin` and `omniqa:end`
markers.

### 4.3 The key and the account

```bash
cp .env.example .env
```

and fill in `.env`:

```
OPENROUTER_API_KEY=<your key>
OMNIQA_DEMO_EMAIL=demo@shop.test
OMNIQA_DEMO_PASSWORD=demo-password
```

The last two are the shop's demo account, under the names the plan stage gives its variables when it finds the
account in the README (4.4).

### 4.4 The test plan

```bash
omniqa plan
```

A shallow guest crawl of the shop and the README read in full. Then, since the project has no account yet, the stage
looks for one in what it just read, and asks:

```
  Test accounts
  › Found a test account in docs/readme/readme.md › Accounts. Add it as "demo", role member? [Y/n]
```

Enter writes it to `.omniqa/test-accounts.yaml` as the names of two variables, `OMNIQA_DEMO_EMAIL` and
`OMNIQA_DEMO_PASSWORD`, whose values section 4.3 put in `.env` (none is read from the README into a file or a line of
output). Should the model name the account otherwise, its variables carry that name, and the keys step at the end of
this command prints the `.env` lines to add. `n` leaves the project with no account: the plan is then a guest's, and
`omniqa init` picks up an account you add to the file later ([reference](reference.md#test-accounts)).

Then the planner (the `writer` role) writes `tests/plan.md` and the
plan reviewer (the `reviewer` role) judges it, up to three rounds. Then the plan opens as a page in your browser (4.5):
uncheck what should not be covered, rename a tag the planner gave (a field with a pencil for each tag, above the cards), add feedback
for one more planner round, press Approve. Without a browser at hand
(`OMNIQA_NO_OPEN=1`, or input piped in) the terminal asks `Approve this plan? [y/N/feedback]` instead: `y` approves it,
text is one more planner round with that feedback, Enter leaves a draft. (`omniqa plan --approve` approves without
asking and looks for no account; the smoke test runs that, with the demo account written to the file beforehand.) The shop has to be running (section 4.1): when its page does not load, the stage stops
before any model call with `omniqa plan: stage plan failed: environment local at http://127.0.0.1:3000 did not load (is the
product running there?): net::ERR_CONNECTION_REFUSED at http://127.0.0.1:3000/; fix it and run omniqa plan again`, and a
later `omniqa plan` or `omniqa init` starts the stage over. Each stage prints under its own header. What the smoke
test's last run found and made, in 117 seconds:

```
Stage 1/5  Plan
────────────────────────────────────────────────────────────────────────────────────────────────────

  Groundwork
    crawl  2 pages    local crawled
    repos  none
    docs   1 file     readme (1 file, 1 written, 0 unchanged)
    index  12 chunks  from 5 files

  Planning  planner: anthropic/claude-sonnet-5.5 (writer) · reviewer: anthropic/claude-opus-5.5 · up
            to 3 rounds
    round 1  6 suites, 21 cases in 7 calls    ✖ revise   The core flow of this shop, adding an item
                                                         to the cart, has no P0 case …
    round 2  6 suites, 21 cases in 2 calls    ✔ approve  Facts: "Scope: e2e, api"; "Environments:
                                                         local http://127.0.0.1:3000 (dev, mutations
                                                         on, explore on)" …

  Plan  tests/plan.md
    suites    6
    cases     21
    tiers     dev 21
    priority  P0 9 · P1 9 · P2 3
    types     e2e 9 · api 12
    reviewer  approved after 2 rounds (11 model calls); evidence: …

Stage 2/5  Approval
────────────────────────────────────────────────────────────────────────────────────────────────────
  ✔ Plan approved: tests/plan.md is the suite's index.

Stage 3/5  Keys  omniqa doctor
────────────────────────────────────────────────────────────────────────────────────────────────────
  …
  no problems
Next: omniqa init runs the knowledge build (stage knowledge), or omniqa knowledge build.
```

Plans differ from run to run: the smoke runs drew 5 to 7 suites and 18 to 25 cases, approved after two rounds in 11 to 14
model calls. `tests/plan.md` is plain markdown, one table per suite; edit it freely. Where the planner leaves out something
the product has or you asked for, because no test can do it here, the `Plan` table above ends with a `left out` row for
each, saying what would allow it (an account in `.omniqa/test-accounts.yaml`, a switch of `.omniqa/product.yaml`, an
environment); the plan's page shows the same lines.

### 4.5 Look at the plan in your browser

```bash
omniqa plan review
```

The page the approval opened, again at any time: the cases where their tests stand, a level at a time (a card for dev and
one for prod; a click opens the cards of its e2e and api cases; a click on one of those opens a group for every
tag, and a click on a group its cases), a checkbox per group and per case, live counts, the reviewer's
verdict, what the planner left out, the plan's tags, a feedback box. Uncheck what should
not be covered and press Apply: the unchecked cases become `skipped` (the writer leaves them alone unless `omniqa write --case` names one), a tag
whose field you typed another name into has that name on every case and in the tests already written, feedback runs one more
planner round, and your approval stays. `omniqa plan review --static` writes `tests/plan.html` instead, for a look without a
server. (The smoke test runs the page with `OMNIQA_NO_OPEN=1`, which keeps a browser from opening, and presses Apply with an
HTTP POST, nothing unchecked: `Plan review: no change`.)

### 4.6 The knowledge base

```bash
omniqa knowledge build
```

One line per pass: the documentation in full, a crawl of `local` as a guest and as `demo` with every request recorded
(`api/endpoints.md`, `api/auth.md`), the cross-reference, and the product scheme written by the `analyst` role and judged by
the reviewer. It crawls a production-tier environment only when one is named with `--env` or there is no dev tier. On the last
run, in 96 seconds:

```
static: no repositories in product.yaml
docs: readme 1 file (0 written, 1 unchanged)
crawl local as guest, demo: 4 pages, 10 requests, 2 endpoints, 0 scripts (0 source maps), 0 forms, 1 links
xref: exact 0, pattern 0, guess 0; unmatched endpoints 2, handlers 0, pages 2
scheme: round 1: creator wrote 2 parts, 2 connections in 12 model calls; reviewer: revise — 1) Citations to sections that do not exist: crawl/home.md and crawl/guest/home.md …
scheme: round 2: creator wrote 2 parts, 2 connections in 3 model calls; reviewer: approve — Scheme: "Endpoints: GET /api/items (source: api/endpoints.md › /api; …"
scheme: approved after 2 rounds (2 parts, 2 connections, 2 entry points, 3 entities); 17 model calls
index: 49 chunks from 17 files
knowledge commit: no-repo built 2026-10-23T16:54:00.381Z; 17 model calls of 80
```

The crawl records the requests each page makes: the home page's `GET /api/items` (guest 200, `demo` 200) and the login's
`POST /login` are the two rows of `api/endpoints.md`. The scheme is the reviewed summary of the product, every statement and
the Overview citing their sources; here the reviewer approved it after two rounds. A scheme the reviewer still refuses
after three rounds stays on disk with its feedback in `.omniqa/knowledge/review.md` and does not block the next step: fix
it by hand and run `omniqa knowledge review`, or build again.

### 4.7 Write the P0 tests

```bash
omniqa write --priority P0 --budget 120
```

For each P0 case the writer walks the flow once in a browser session (so the steps are recorded), writes one `test()` into
`tests/<tier>/e2e/<suite>.e2e.ts` (an API case into `tests/<tier>/api/<suite>.api.ts`), the folder of its tier (`dev` or `prod`) and its kind, with the tags of its row, runs it once, and the reviewer judges it. An API test
asserts the status, the content type and the top-level keys the request returned (for an error answer also the error's text),
never a whole body. When the budget is reached the run stops cleanly: the cases it finished stay written, the one it was on
stays `planned`, and the next `omniqa write` picks up where it stopped (from the draft the reviewer had judged by then, kept as a `test.fixme`, where there is one).

On the last run, in 315 seconds:

```
write: 9 cases on local (desktop); budget 120 model calls
  storefront-1 round 1: writer 8 calls, session 1 call → tests/dev/e2e/storefront.e2e.ts (4 steps, 1 recorded); first run passed (0 model calls); reviewer revise — …
  storefront-1 round 2: writer 6 calls, session 1 call → tests/dev/e2e/storefront.e2e.ts (4 steps, 1 recorded); first run passed (0 model calls); reviewer approve — …
storefront-1: written tests/dev/e2e/storefront.e2e.ts (18 model calls, 55.5 s)
…
  api-session-1 round 1: writer 8 calls, session 0 calls → tests/dev/api/api-session.api.ts (POST /login as guest: 200 application/json, keys ok; sets cookies user); first run passed (0 model calls); reviewer approve — …
api-session-1: written tests/dev/api/api-session.api.ts (9 model calls, 30.5 s)
…
written 9, needs a human 0, failed 0; 102 model calls (writer 80, sessions 11, first runs 0, reviewer 11) in 314.6 s; tokens 918,300 in (247,600 read from cache), 41,900 out
coverage: wrote tests/coverage.md (21 plan cases, 9 tests on disk) and README.md
```

(A first run replays what the session recorded, so it cost nothing here. With `replay: false` it plans the steps again, a
few model calls per step.)

A case ends one of three ways. `written`: the reviewer approved the test and the plan row names its file. `needs a human`:
three rounds went by without the reviewer's approval, so the test is a `test.fixme` with the reviewer's last feedback in a
comment above it, which `omniqa coverage` shows as why the case needs a human;
fix it by hand, write it again with `omniqa write --case <id>`, or uncheck it on the review page. A case
whose writer ended without a test needs a human too, with no file: it asks for what one test cannot do (`omniqa status` has the
writer's reason), so change it in the plan; `omniqa write` leaves it alone until `--case` names it. `failed`:
something other than the case stopped it (its test file holds another case's test under its id); the row stays `planned`. An API case that spans requests (log in, then call an
endpoint with the session) makes the earlier ones as `before` steps of the same test.

### 4.8 Run the tests

```bash
omniqa test
```

A run replays the recordings: no model call unless the page changed; on the last run `9 passed` in 2.7 s, zero model calls.
A step that no longer fits the page is planned again by the model, which is shown how the step was recorded, and judged by the
reviewer (a heal). `omniqa test` prints
each test's model calls on its line and the run's in the summary it ends with. `omniqa test --no-replay` makes the run
agentic instead: it plans each step through the executor and checks each assert with the
verifier, a model call per action of an `agent.do` step and one per `agent.assert` (about 2 to 4 per e2e test), none for an
API test; a step that does not repeat its recording goes to the
reviewer, as a heal would.

When a test fails, the summary's last row names a report: `report/index.html`. Open it in a browser. It
has a page per kind of test, and for a failed e2e test the steps in the test's own words, a picture of the page before
each action with a ring where the action landed, played one after another and as an animation to download
([docs/reference.md](reference.md#the-report-of-a-failed-run)). Nothing of it is in git.

### 4.9 What is covered

```bash
omniqa coverage --tree
```

The tree of features, test files and tests with their status and last result, then what no case covers yet, then the
counts; on the last run:

```
Coverage: Shop · 21 plan cases, 9 tests on disk
├── shop-pages [frontend]
│   ├── storefront — Shop page and navigation (3 cases: 2 written, 1 planned)
│   │   └── tests/dev/e2e/storefront.e2e.ts
…
Counts: written 9, planned 12, skipped 0, needs a human 0, unplanned 0 · tiers: dev 21, prod 0 · priorities: P0 9, P1 9, P2 3 · last run: 9 passed, 0 failed, 0 skipped, 12 never ran
```

`omniqa coverage` alone opens it as a page in your browser, a card per tier, then per kind, then the tests by tag with an Add test form per group (without a terminal, as in CI
or with its output piped, it prints the tree). `omniqa write --priority P1` writes the next priority, with the default
budget (480 model calls a case, three rounds at their cap of 160) unless you give a lower one.

### 4.10 Ask the QA agent

```bash
omniqa chat
```

Ask in plain words, for example `what is covered and what failed last?`; `/status`, `/runs`, `/quit`. The agent answers from
the status, the plan, the knowledge base and the recorded runs, and names the tools it used and the model calls.
`omniqa ask "<question>"` asks once. On the last run the question took 7 seconds and two model calls:

```
> what is covered and what failed last?
Nothing failed. The last run (desktop on local, 2026-10-23T16:59Z) had 9 passed, 0 failed, 0 skipped. Per `read_coverage`, 9 of the 21 plan cases are written and passing; the other 12 are planned and have never run.

**Covered (written, passing):**
- Storefront (`tests/dev/e2e/storefront.e2e.ts`): storefront-1 and storefront-2.
…
  tools: read_coverage · 2 model calls
```

### What the first run cost

A recorded run of the smoke test on a fresh clone (macOS, Sonnet 5.5 for every role and Opus 5.5 for the reviewer through
OpenRouter):

| Step | Seconds | Model calls |
|---|---|---|
| `install.sh` (the packages and the pinned Chrome already on the machine) | 5 | 0 |
| `omniqa init` (the interview) | 0 | 0 |
| `omniqa plan` | 117 | 11 |
| `omniqa plan review` | | 0 |
| `omniqa knowledge build` | 96 | 17 |
| `omniqa write --priority P0 --budget 120` | 315 | 102 |
| `omniqa test` | 4 | 0 |
| `omniqa coverage` | 0 | 0 |
| `omniqa chat`, one question | 7 | 2 |
| **total** | about 9 minutes | **132** |

The runs before took 117 and 125 model calls. On a machine without the packages in Bun's cache or the pinned Chrome,
`install.sh` downloads them first (a few hundred megabytes).

## 5. Your own product

### 5.1 The folder

`omniqa init qa` in the product's repository (or `omniqa init ~/<product>-qa` for a QA repository of its own, which init makes a
git repository), then the interview (section 4.2) and `cd` into the folder.

### 5.2 The interview for a real product

- **Environments**: each is asked two things, its tier and whether data may change there. A dev-tier environment where
  the agent may change data (`staging`: tier `dev`, mutations `y`), and production (`production`: tier `prod`;
  mutations `n` makes it read-only): on a read-only environment the agent navigates, scrolls and follows links, and
  refuses to type, select or press a button, before any model is asked. Every environment is crawled, whatever these
  say: a crawl follows links and signs in, and sends no other form. A model may act on both tiers,
  since some flows reproduce only on production; `explore: false`, a line you add to an environment in
  `.omniqa/product.yaml`, makes it replay-only (init does not ask for it). `replay`, which init writes with a `true` for
  each device of the e2e tests (`replay: { desktop: true }`), says whether that device's runs replay there: `true` replays
  the recordings, `false` makes every run agentic (section 6). The writer walks and first-runs a prod case (`omniqa plan add "<suite>:
  <title>" --tier prod`) on production, every other case on the dev tier; `omniqa test prod` (or `--env
  production`) runs the prod tests there, healing a miss; every step the model explores or heals on production
  is counted in the run's summary and kept as an `omniqa: explored on production` line by `omniqa status` and the pull request.
- **Repositories**: local paths or git urls (cloned shallowly into `.omniqa/repos/`). The knowledge build maps routes, API
  handlers, models, auth and pipelines from the code, without a model.
- **Tests you already have (separate repo)**: a repository of the tests your team already wrote, apart from the product's,
  as a local path or a git url. Their titles are read, and the whole suite once a commit (nothing is installed or run):
  the plan takes each flow they check that a test can do here, and the accounts they sign in with are offered as test
  accounts, with the environments each one exists on (a password stays a variable of `.env`; no password reaches the
  model). An ssh url (`git@host:group/tests.git`) is read with this machine's ssh key; an https url with `TEST_REPO_TOKEN`
  from `.env`, else with the product's token. At a terminal an https url is tried as you type it: one that asks for a
  sign-in is offered as its ssh url where your ssh key reads that (`1` takes it), or kept with `TEST_REPO_TOKEN` in the To
  do (`2`, with where the token is made). One the plan stage still cannot read stops it before its crawls, with both ways;
  a local clone's path works too. Only commands run on your machine read the team's tests, so CI needs no copy of the
  token.
- **Documentation**: paths or urls (markdown, HTML, text; PDFs when `pdftotext` is installed). A url is opened as you
  type it: a page behind a sign-in, or one that shows no text, is said at once and not taken; save such a page as a PDF
  or markdown file in the folder and give its path instead.
- **Testing kinds**: `2` (or `api`) adds deterministic API tests from the endpoints the crawl recorded; `3` (or `visual`)
  adds screenshot tests, each page against its baseline on the machine that runs them, from the product's sitemap or
  the pages you list ([visual tests](reference.md#visual-tests)); several as `2 3`. Left off here, they are turned on later
  with `omniqa add api` and `omniqa add visual` (below).
- **Native apps**: per platform the app and where it runs: [devices.md](devices.md).
- **Accounts**: not asked. The plan stage looks for them in the repositories and the documentation and asks before it
  adds one ([test accounts](reference.md#test-accounts)).
- **A mailbox**: not asked either. Where your team's tests read their letters in Mailpit, MailHog, Mailosaur or Mailtrap,
  the plan stage offers the same mailbox, and for another service it says how to read it; else add `mailbox:` to
  `.omniqa/product.yaml` for the flows a letter proves ([a mailbox](reference.md#a-mailbox)).
- **What the product's admin does**: not asked either. Where your team's tests have a helper that acts as the admin through
  the admin API (a subscription given to a user, an account deleted), the plan stage offers to write `.omniqa/admin.ts`
  from it, a draft for you to read; else write the file for the flows an admin starts
  ([admin actions](reference.md#admin-actions)).
- **Models**: section 6.
- **Anything else the agents should know**: what the questions above could not take (production signs in through Google
  only; test accounts have no payment method), one note a line; it lands outside the comment of `.omniqa/instructions.md`,
  which every model's system prompt carries, and can be edited there any time.

Then `omniqa init` again runs every stage in one go (plan, approval, keys, knowledge, the review page, the writer on the dev
tier and, after a question, on the prod cases), or take them one by one as in section 4.

API tests left off at the interview are turned on with one command, once `omniqa init` has finished there. `omniqa add api`
sets `scope: { api: true }` in `omniqa.config.ts`: each tier's CI file gets an `api` job, one planner round on top of the
plan you have adds the api cases, a line says what the round did to the cases that were there, you approve the plan as
at `omniqa init`, and the api cases are written. It is safe to repeat: a run that stopped (a key not set, an approval
you declined, a case that failed) goes on from where it stopped, and a run with nothing left to do says
`omniqa add: nothing to do: api is set up`. The CI files are written for the environments `product.yaml` has now. A CI
file you changed since OmniQA wrote it is asked about (`1` replaces it, `2` or Enter leaves it and prints the job to
paste); one with changes that are not committed, one git does not keep and one you deleted are left as they are, with
the job printed (a tier's file that is gone comes back where the file that starts the tiers still names it). A setting
the command cannot edit (a `scope` written over several lines) stops it before any file changes, with the line to write
yourself. It ends with what changed and a To do: commit and push it.

Visual tests are turned on the same way with `omniqa add visual`: it sets `visual: true` in the scope, asks where the pages
come from (`1` the product's sitemap, `2` a list you write in `.omniqa/visual-pages.yaml`), which devices they are captured
on (`1` desktop, `2` mobile, `3` both: the file's `devices:`, each one's project turned on in `omniqa.config.ts`) and where
the tests run (`1` this machine, `2` Docker: [5.5](#55-visual-tests-in-docker)), adds `.omniqa/visual/` to
`.gitignore`, since the baselines stay on the machine that takes them, and writes the visual roles into `omniqa.config.ts`: the
model that judges a changed page and two that check it, on OpenRouter whatever your other roles use, so `.env` needs
`OPENROUTER_API_KEY` (a key is made at openrouter.ai/keys). The first `omniqa test visual` there takes each
page's baseline; a later run compares, and `omniqa visual report` opens the report, where a change you meant is accepted. A
cookie bar, an age gate or a popup that the environment's `cookies` and `localStorage` cannot close is closed by code in
`.omniqa/visual-hooks.ts`: ask `omniqa chat` to write it. At a terminal, `omniqa init` and `omniqa add visual` open the
start page on each project and name what still covers it in their To do.

### 5.3 Two knobs real sites need

- **Cookie notices, age gates and modals**: a notice every visitor answers (cookies, an age to confirm) is a step of the
  test, as a visitor answers it: `omniqa write` makes it the test's first step, before the sign-in, and a `logIn` at a login
  form such a notice covers fails with a line that names it. What only shows now and then (a news or promo modal) no step can
  count on: list what turns it off under the environment's `cookies:` or `localStorage:` in `.omniqa/product.yaml`; every
  browser context gets them before its first page.
- **Bot management**: a host that stalls plain HTTP clients still answers a browser; `api: { mode: page }` (the default on a
  production tier) sends the API tests' requests from a page that opened the site first.

### 5.4 CI

`omniqa init` asks which CI the project's repository runs (`github`, `gitlab` or `none`; `--ci` with `--yes`, the default read
off the folder's git remote or the first repository url) and writes the files in place at the repository root:
`.github/workflows/omniqa.yml`, or `.omniqa/ci/gitlab-ci.yml` with a `.gitlab-ci.yml` that includes it (one of yours is left
alone; init prints the `include:` line to add). That file runs nothing itself. It has a job per tier, `dev` and `prod`, and
a tier's job only starts the tier's own file: `.github/workflows/omniqa-dev.yml` and `omniqa-prod.yml` (called workflows), or
`.omniqa/ci/dev.yml` and `prod.yml` (child pipelines). A tier's file has a job per test type: `e2e`, and `api` with API tests.
The `e2e` job is a job for each group of the tier's e2e tests, so a long suite is many short jobs and not one that runs out
of time. A test's group is its tag (`@auth`; the first where it has several, `untagged` where it has none), so every test is in one group. The
`e2e groups` job lists the groups (`omniqa test dev e2e --groups`), and each group then has a job named as the group is, which
runs `omniqa test dev e2e --group @auth`. The list is a job of its own because neither host lets a job decide while it runs
which jobs there are: a GitHub matrix takes its values from a job that ended before it, and a GitLab job that starts a
pipeline runs no script. On GitHub the `e2e` job is a matrix of the list (`dev / @auth`, `dev / @cart`, `dev / api`); on
GitLab it starts a pipeline of the groups' jobs, a card beside the tier's graph that opens to them, and what a group's job
runs is a file of its own, `.omniqa/ci/dev-e2e.yml`, to change for every group at once. The jobs start together but for
that list, and none stops when another fails. A project whose CI runs one tier has that tier's job and files alone. On GitLab
the interview also asks the tags of the project's runners (`--runner-tags team_runner,docker` with `--yes`; none by default) and
writes them as `tags:` on every job a runner takes: where no runner takes a job without a tag (Settings → CI/CD → Runners
lists each runner's), a job that names none waits and never starts. Each
job installs the newest OmniQA with the line of section 2 (`releases/download/v<version>` in place of `releases/latest/download` there holds CI on one) and runs its tier's tests of its type, a group's job its group's
(`omniqa test dev api`, `omniqa test dev e2e --group @auth`), on every push (GitHub; a pull request is checked by its branch's push, once) or merge request (GitLab) that touches a test file (`tests/**/*.ts`); anything
else, a README, the recordings, the config or the knowledge, runs nothing on its own (so the commits and pull requests a run
persists do not start another; on GitLab, which counts every file of a new branch as changed, a push to a branch of OmniQA's own,
`omniqa/…`, starts nothing by a rule of the file), and the Actions tab's Run workflow (GitLab: New pipeline under Build → Pipelines) runs the suite by hand. Widen the
paths in the file if a project wants more. A runner cannot reach an environment on your machine (`localhost`, `127.0.0.1`): a tier
whose environments are all there gets no job and no file, and init says so under the CI file (`omniqa init --force` writes
them once one is deployed). Where the tier's first environment is there and another is deployed, its jobs name that one
(`omniqa test dev api --env staging`). With no deployed environment at all the jobs are written and have nowhere to run
until a url in `product.yaml` is a deployed one. A job's line ends with `--pass-with-no-tests`: a run in which a tier or a
pattern that was named matches no test exits 1 (a typo is no green run), and in a job a tier, a type or a group that has no test is fine. A project in a `qa/` folder gets the job running in that folder, watching that
folder's test files. Add each name of `.env.example` with the value from your `.env` under Settings → Secrets and
variables → Actions on GitHub, or Settings → CI/CD → Variables on GitLab, there with `GITLAB_TOKEN` too: a project access token
with the `api` and `write_repository` scopes, since the job token cannot push (gitlab.com's Free plan has no project access
tokens: there it is a personal access token with the same scopes, made under your avatar → Edit profile → Access → Personal
access tokens → Generate token → Legacy token, which reaches every project of the account, so give it an expiry date), and there
protect each branch the tests run on (Settings → Repository → Protected branches), since GitLab gives a variable with Protect
variable ticked only to a protected branch's pipelines; init's output lists the names under To do,
below the files it wrote, and as a step of Next (in the first of the three setup steps below once it also wrote the deploy job). In CI,
`omniqa test`, `omniqa write` and
`omniqa sync` persist their changes by default: heals, the refreshed `tests/coverage.md` and README block, and new tests are
committed on the branch under test, or opened as a pull request on a protected branch or from a production-tier environment
(a `gitHosts` token, `GITHUB_TOKEN` on GitHub Actions). Of the test jobs only a group's job of the e2e tests can push: an API run records
nothing, so that job reads the repository. The groups' jobs push side by side, each what it healed: where the branch refuses a
push because another job's went first, the commit is made again on top of that one, and a recording file two groups changed
keeps the tests of both. On a protected branch, or a production-tier environment, the groups that healed share one pull
request for the run (a GitLab pipeline, a run of GitHub Actions): the first opens it, `test: heals of the dev e2e tests`
from `omniqa/heals-dev-e2e-<run>`, and each other adds its commit and its rows to the description, a table of what was healed and why. GitHub lets a workflow open pull requests only once Settings → Actions →
General → Workflow permissions allows GitHub Actions to create and approve pull requests; until then the run fails after the
tests with the branch pushed and the compare page to open it by hand. A run of `omniqa test` commits only when it healed or
recorded a step: a new or edited test pushed comes back with its recording, and a run that changed no recording, a failed
one included, commits nothing and opens no pull request (its results are in the job, not in the repository). A group's job
commits the refreshed coverage with the recordings it changed, as every run that persists does. `tests/coverage.md` is one
file for every group and each job knows its own tests' results, so a job whose commit is made again on another's writes the
coverage again there, and the file keeps the results the other job wrote into it. A failed run says why after the counts (each failed test with its reason), and on GitHub Actions also as an
error annotation per failure, visible on the Checks tab and the pull request, and as the run's job summary; a job keeps
`report/` (the pages of its run's report), `test-results/` (the failure screenshots and the run's JSON report) and `.omniqa/runs/` (the transcripts) as its own
artifact of a failed run (`omniqa-dev-e2e-auth-results`: the tier, the type and the group; `omniqa-dev-api-results`), and a GitLab job keeps them as its artifacts: download them and open `report/index.html`
(a GitLab whose Pages serve job artifacts opens that page from the job's artifacts in the browser). The report's page of each kind is also kept as one file that carries its pictures (`omniqa-dev-e2e-auth-report.html`, a group's; `omniqa-dev-api-report.html`): on GitHub
an artifact of its own on the run's page, which opens in the browser and which the job summary names; on GitLab a file among the job's artifacts, whose address is the last line the failed run prints in the job's log: GitLab shows it in the browser where its Pages serve job artifacts, and offers it as a download elsewhere. A public repository's run writes no report pages, since anyone can download its artifacts. The commit or pull request a run persists leads with
the counts and the failures. CI retries a failed test once with replay off and not at all on a replay (`omniqa test --retries 2` in the job for more).

A project set up before the tiers had files of their own (one job for every type), or before the e2e tests had a job per
group (one `e2e` job a tier), keeps working as it is. `omniqa init --force` writes the files above, and so does
`omniqa add api` at its question about the workflow. The checks are then named after the tier and the group or the type
(`dev / @auth`, `dev / api`), so a branch protection that requires `e2e` by name is set again; a group has a check once a
test carries its tag first.

The interview also asks whether to publish the scheme page (`--pages` with `--yes`; no by default). On GitHub a second workflow,
`.github/workflows/omniqa-pages.yml`, deploys `.omniqa/knowledge/scheme.html` to GitHub Pages after every push to the default
branch that changes it, once Pages is enabled under Settings → Pages with GitHub Actions as the source; the site is public
unless the organization is on GitHub Enterprise, and a private repository needs a paid plan. On GitLab a `pages` job in
`.omniqa/ci/gitlab-ci.yml` does the same, visible to project members or to everyone as the project's Pages visibility says.
The README's Working here line links the site; deleting the workflow or the job stops publishing.

When a repository you named is a GitHub or GitLab url, init also writes the deploy job: `.github/workflows/omniqa-deploy.yml`, or an
`omniqa deploy` job in `.omniqa/ci/gitlab-ci.yml`. After a product deploy it runs `omniqa sync --suite`: the whole suite on the
deployed environment, the failures posted to the team channel and handed to the fixer, the knowledge rewritten where the change
lands, one commit or pull request when a test changed (a deploy that changed none opens nothing; a pull request that is still open takes the next deploys' changes too, one per branch until it is merged), and a second message with the healer's outcome. When the deploy added functionality no test
covers, the pull request starts with the tests OmniQA proposes for it, as a list of boxes, and the channel gets one line with a
link: untick what you do not want and tick the last box, and the job init writes beside the deploy job
(`.github/workflows/omniqa-write.yml`; on GitLab the manual job `omniqa write selected` in the merge request's pipeline) writes the
chosen tests into that pull request; the others are declined and not proposed again. A project set up by an older OmniQA gets the
job with `omniqa init --jobs`, which changes nothing else. The interview asks one question more for it,
right after the repository urls: where the product is deployed from (GitHub Actions, GitLab CI, or elsewhere: a script, a server,
by hand; the product repository's host by default; `--deploy-from github|gitlab|other` with `--yes`, next to `--repo <url>`). Under
the listing of the files it wrote, init prints the setup as three steps, and `omniqa doctor` prints them again whenever the config
has a `changelog`, with the QA repository's path read off its remote:

1. **The secrets of the QA repository**, under Settings → Secrets and variables → Actions (GitLab: Settings → CI/CD → Variables,
   masked), each with the value it has in `.env`: the model key and the other names of `.env.example`; `PRODUCT_REPO_TOKEN` only if
   the product repository is private, the token OmniQA reads it with (the commits and files a deploy changed, the clone the
   knowledge is built from): on github.com a fine-grained personal access token with Repository access limited to the product
   repository and Contents: read-only (a repository owned by another user's account takes a classic token with the `repo` scope,
   from an account that can read it), on GitLab a project access token of the product project with the Reporter role and the
   `read_api` and `read_repository` scopes, or a personal access token with those scopes; `SLACK_WEBHOOK_URL` only for the
   notifications (one message after every deploy: the tests passed, or which failed, were rewritten or were healed), a Slack incoming webhook that posts into one channel
   (api.slack.com/apps → Create New App → Incoming Webhooks → Activate → Add New Webhook to Workspace → pick the channel → copy the
   URL). Both work by name: a set variable is used, an unset one skipped, and nothing in the config is uncommented
   (`changelog.tokenEnv` and `notify.webhookEnv` only rename them). On GitHub `GITHUB_TOKEN` comes from Actions, and Settings →
   Actions → General → Workflow permissions must allow GitHub Actions to create and approve pull requests, since heals on production
   come back as pull requests; on GitLab the variable `GITLAB_TOKEN` is a project access token of the QA project with the Maintainer
   role and the `api` and `write_repository` scopes, since the job's own token cannot push the heals or open merge requests
   (on gitlab.com's Free plan, which has no project access tokens, a personal access token with those scopes, from an account
   that is a Maintainer of the QA project). GitLab gives a variable marked Protected only to the pipelines of protected branches
   and tags: keep Protect variable ticked on the variables and protect each branch the tests run on (Settings → Repository →
   Protected branches). On any other branch the push of a heal is refused, and the run says that `GITLAB_TOKEN` is not set in the job.
2. **`OMNIQA_TRIGGER_TOKEN` and one `curl`**, the only things the product side holds. The token lets the product's deploy start the
   QA repository's deploy job: for a QA repository on GitHub, a fine-grained personal access token made on github.com (Settings →
   Developer settings → Personal access tokens → Fine-grained tokens) with Repository access limited to the QA repository and
   Contents: read and write; for a QA project on GitLab, a pipeline trigger token of that project (Settings → CI/CD → Pipeline
   trigger tokens → Add new token). It goes where the product deploys from: the product repository's Actions secrets, the product
   project's CI/CD variables (masked), or the secret store of the machine or script that deploys, never a committed file. The `curl`
   goes after the step that deploys: a `run: |` step of the product's workflow with the token in its `env:`, a `- |` line at the end
   of the deploy job's `script:` in its `.gitlab-ci.yml` (block scalars both, since a plain YAML scalar may hold neither the `curl`'s
   `: ` nor its quotes), or the command the script or the operator runs once the deploy succeeded. Its form follows the QA host,
   with no payload:
   `curl -sS -X POST -H "Authorization: Bearer $OMNIQA_TRIGGER_TOKEN" https://api.github.com/repos/<owner>/<qa>/dispatches -d '{"event_type":"omniqa-deploy"}'`
   for a QA repository on GitHub, and
   `curl -sS -X POST -F "token=$OMNIQA_TRIGGER_TOKEN" -F ref=main https://gitlab.com/api/v4/projects/<owner>%2F<qa>/trigger/pipeline`
   for a QA project on GitLab (`ref` is the QA repository's branch, the url its instance).
3. **A first run by hand**: Actions → omniqa deploy → Run workflow, both inputs left empty; on GitLab Build → Pipelines → New
   pipeline with a variable `OMNIQA_ENV` set to the production environment. A run takes the head of the product's branch and the
   first production-tier environment (else the product's default one); a deploy of another commit or environment names them, by hand in the inputs (GitLab: the
   variables `OMNIQA_SHA` and `OMNIQA_ENV`) and from the pipeline in a payload:
   `-d '{"event_type":"omniqa-deploy","client_payload":{"sha":"<commit>","environment":"<name>"}}'` on GitHub,
   `-F "variables[OMNIQA_SHA]=<commit>" -F "variables[OMNIQA_ENV]=<name>"` on GitLab.

### 5.5 Visual tests in Docker

CI runs the e2e and API tests; the visual tests run on one machine, the one that keeps their baselines, at the times
`schedule:` in `.omniqa/visual-pages.yaml` gives each project (`desktop: [10:30]`). `omniqa init` and `omniqa add visual`
ask where: `1` this machine, where `omniqa serve` runs them as long as it runs; `2` Docker, on this machine or another,
where nothing but Docker is installed. The To do of the answer `2`:

1. Docker on the machine that runs the visual tests: Docker Desktop on a Mac or Windows, Docker Engine on Linux
   ([docs.docker.com/get-started/get-docker](https://docs.docker.com/get-started/get-docker/)).
2. On another machine: a clone of the project's repository, with `.env` copied into its folder (git keeps neither `.env`
   nor `.omniqa/visual/`).
3. In the project's folder there:

   ```bash
   docker compose -f .omniqa/serve/compose.yaml up -d
   ```

`.omniqa/serve/compose.yaml`, which `omniqa init` writes, runs `omniqa serve` on the image each release publishes for the
OmniQA that wrote the file (`ghcr.io/iaros-iaros/omniqa:<version>`): OmniQA, the pinned Chrome for Testing and fonts for
every script (Noto, with Chinese, Japanese, Korean and color emoji; Liberation where a page asks for Arial, Times New
Roman or Courier New). It starts again with Docker, after a reboot too; `docker compose -f .omniqa/serve/compose.yaml logs -f`
shows what it does, `down` stops it. The project's folder is mounted, not copied: a `git pull` there reaches the next run,
`.env` is read from it, and the baselines and the runs stay in its `.omniqa/visual/`. On Linux, OmniQA runs as the owner
of the folder, so what it writes there stays yours.

- **The clock**: the times are on the clock of `timezone:` in `.omniqa/visual-pages.yaml`, which `omniqa init` and `omniqa add
  visual` write from the machine they run on (`timezone: Europe/Berlin`), and every run captures the pages on it, whoever
  starts the run, so a page that shows the time looks the same from any machine; a container, like most servers, is on UTC.
  `omniqa serve` names the zone on its first line.
- **The reports**: on the machine that runs Docker at `http://127.0.0.1:8788`, where Accept takes a page's new look as its
  baseline, and where the Slack message's button opens them. On other devices through `OMNIQA_REPORT_URL` and
  `OMNIQA_REPORT_PASSWORD` in `.env` ([reference](reference.md#on-a-schedule)): a proxy of yours on that machine serves https
  and passes it to `127.0.0.1:8788`.
- **The baselines**: Docker's Chrome draws text unlike the Chrome of a Mac, so baselines taken outside Docker do not match
  it. With Docker on the machine that took them, delete `.omniqa/visual/` first (the To do says so where it exists), and the
  first run in Docker takes its own; `docker compose -f .omniqa/serve/compose.yaml run --rm omniqa omniqa test visual` takes
  them before the first time comes.
- **Another OmniQA**: the image's tag in `compose.yaml` is the version; another one comes with another Chrome, whose
  pictures can differ from the baselines.
- **The change webhooks**: where `omniqa.config.ts` has a `changelog`, the same container serves them, on port 8787 (5.6).
- **Processors**: the image is built for Intel and AMD (`linux/amd64`) and for ARM (`linux/arm64`: an Apple Silicon Mac, an
  ARM server), and Docker takes the machine's. Docker on Windows was not tried.

### 5.6 Keeping it current: the changelog

`changelog` in `omniqa.config.ts` names the repository and branch whose changes OmniQA follows (init writes it from the repository
url); `PRODUCT_REPO_TOKEN` when it is set (`changelog.tokenEnv` renames it), else the `gitHosts` token, reads them. Three ways in,
all the same pipeline (`omniqa sync`: the tests first, the knowledge where the change lands, the fixer, one commit or pull
request, one message to the channel):

- **A deploy** (the one to set up first, §5.4): the product's deploy pipeline starts the deploy job with one `curl`, which runs the
  suite of the deployed environment and maintains from there. The knowledge pass crawls the running product, so the deploy is when
  both the code and the product changed.
- **Polling**: a scheduled CI job runs `omniqa sync --poll`; each run compares the branch head with the last one it saw and re-runs the
  impacted cases only.
- **Webhooks**: `omniqa serve` on a host where OmniQA is installed (as in section 2), behind HTTPS, with the repository's webhook
  pointed at `/webhooks/github` or `/webhooks/gitlab` and the secret named by `changelog.webhookSecretEnv` in `.env`. Or in
  Docker: `docker compose -f .omniqa/serve/compose.yaml up -d` (5.5), whose file publishes port 8787 where the project
  has a `changelog`.

`omniqa sync --from <sha>` replays one change by hand.

### 5.7 Your editor

`omniqa init` writes `.mcp.json`: Claude Code (and Cursor, from `.cursor/mcp.json`) starts `omniqa mcp` in the folder,
the `omniqa` on your PATH. The tools follow the commands: status, plan,
coverage, write, test, ask, and a browser session that authors a test through OmniQA's own executor.

## 6. Models and cost

| Role | Does | Default |
|---|---|---|
| `executor` | `agent.do` and `agent.assert`: one decision per step | through OpenRouter DeepSeek's latest Flash at effort `high`; on Anthropic's API Sonnet 5.5 at `medium` |
| `writer` | the planner, the test writer, the fixer | `default`: through OpenRouter Kimi K3.1 Pro at effort `high`; on Anthropic's API Sonnet 5.5 at `high` |
| `analyst` | the product scheme, the repository maps' summaries | `default`: through OpenRouter Kimi K3.1 Pro at effort `high`; on Anthropic's API Sonnet 5.5 at `high` |
| `chat` | the QA agent | `default`: through OpenRouter Kimi K3.1 Pro at effort `high`; on Anthropic's API Sonnet 5.5 at `high` |
| `reviewer` | every reviewer: the plan, the knowledge, each written test, heals, explanations | Opus 5.5 at effort `high` |

`omniqa init` (Enter at every model question) and `omniqa init --yes` write the provider's suggestion. On Anthropic's API: Sonnet
5.5 at effort `high` for `default`, the same model at `medium` for the executor (one action or one verdict a call) and Opus 5.5 at
effort `high` for the reviewer. Through OpenRouter: Kimi K3.1 Pro at effort `high` for `default`, which every role but two
runs on, DeepSeek's latest Flash at `high` for the executor and Opus 5.5 at `high` for the reviewer. The interview writes the roles you answer. A replay (`replay: true`, the default)
costs nothing: recorded steps run with zero model calls, and the model is asked only when a page changed (a heal behind the
reviewer). An agentic run (`replay: false`, or `omniqa test --no-replay`) plans every step and checks
every assert through the models: a model call per action of an `agent.do` step and one per `agent.assert`, about 2 to 4 per
e2e test (31 calls for the 11 e2e tests of one real product's staging suite, while a step still cost one call more), roughly 1 to 2 cents each, a step that does not repeat
its recording reviewed like a heal.

Model calls per command, as measured:

| Command | Model calls | Notes |
|---|---|---|
| `omniqa plan` | about 11 (9 to 14) | planner and reviewer, up to three rounds |
| `omniqa knowledge build` | 14 to 33 (default budget 80) | mostly the scheme and its reviewer |
| `omniqa write`, an e2e case | 17 to 52 on a real product, median about 40; 10 to 26 on the sample shop | the session, the first run, the reviewer, up to three rounds |
| `omniqa write`, an API case | 5 to 10 | |
| `omniqa sync` | 20 to 30 per change (default budget 150) | 0 when nothing the change touches is known |
| `omniqa ask`, a `chat` question | 2 to 5 | |
| `omniqa test` on replay (`replay: true`, the default) | 0 | a heal: about 3 to 5 |
| `omniqa test`, agentic (`replay: false`, a group in `noReplay`, `--no-replay`) | about 2 to 4 per e2e test (1 per action of a do step, 1 per assert), 0 per API test | about 1 to 2 cents a call; a step that does not repeat its recording adds a reviewer call; CI retries a failure once |

At OpenRouter's prices for Sonnet 5.5 with the Opus 5.5 reviewer a call cost about two cents (1 570 calls,
$29.87). The figures of this section were measured on that setup; the OpenRouter suggestion has since become Kimi K3.1 Pro for
every role but the executor (DeepSeek's latest Flash) and the reviewer, and no run has measured its cost yet. Its executor was tried, as the
snapshot `deepseek/deepseek-v4.1-flash-1017`, on a real product's eight production tests, three runs beside two on Kimi K3.1 Pro: the same tests passed, in about two thirds of the time, with
two or three more calls a run, and one call in sixty came back empty. Budgets stop a command cleanly before it exceeds them: `omniqa knowledge build --budget N`, `omniqa write --budget N`,
`omniqa sync --budget N`, `omniqa test --max-calls N` (the tests it did not run to the end are listed, exit 1). To have
the models decide every step on every run (agentic runs), set a device's `replay` to `false` on the environment in
`.omniqa/product.yaml` (`replay: { desktop: false }`, or `replay: false` for every device): each run then costs about 2 to 4
model calls per e2e test. `true` takes it back at once: agentic runs keep the steps' recordings current, so the next run replays.
To have the models walk only some of the tests on every run, those that check a result that is new each time (a chat's
reply, a generated picture), name their group (their first tag) in the environment's `noReplay` (`noReplay: ["@paywall"]`,
the tag in quotes): these cost an agentic run's calls on every run and every device, and the others replay
([reference](reference.md#agentic-runs-and-cached-runs)).

To change a role's model, edit `models` in `omniqa.config.ts`:

```ts
models: {
  default: { provider: "openai-compatible", model: "moonshotai/kimi-k3.1-pro", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", effort: "high" },
  executor: { provider: "openai-compatible", model: "~deepseek/deepseek-flash-latest", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", effort: "high" },
  reviewer: { provider: "openai-compatible", model: "anthropic/claude-opus-5.5", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", effort: "high" },
},
```

A cheaper executor saves the most on first runs; the reviewer is the quality gate, so it is the last role to make cheaper. The
suggested executor moves to each new release of DeepSeek's Flash line, and another model answering can change which element a step takes
and how an assert is judged, with nothing changed in the product: to hold it on one, name its snapshot (`deepseek/deepseek-v4.1-flash-1017`).
Roles you leave out use `default`. `effort` is `none` (no reasoning), `low`, `medium`, `high`, `xhigh` or `max`. The executor's model reads a
screenshot with every call, so it must read images; for Opus 4.6, Sonnet 4.6 and older, add `maxImageEdge: 1092` to its entry
([reference.md](reference.md#model-roles)).

## 7. Troubleshooting

| Symptom | Fix |
|---|---|
| `omniqa: command not found` | `~/.omniqa/bin` is not on this shell's PATH: open a new terminal, or run the `export PATH="$HOME/.omniqa/bin:$PATH"` line the install printed; from a clone, the `export PATH="$HOME/omniqa/bin:$PATH"` line is missing |
| the install line: `curl: (22) The requested URL returned error: 404` | the release's files need a login (a private copy of the repository): the `gh` line of section 2 |
| the install: `the OmniQA of … does not start on this machine` | what the download's Bun printed is above that line. On Linux it needs glibc, as Chrome for Testing does: not Alpine. On x86-64 it needs a processor with AVX2, which older and some low-end ones lack: there, install from the repository (section 2) on Bun's `baseline` build |
| `omniqa doctor`: `chrome … is not installed` or `does not start` | `omniqa install` (on Linux `omniqa install --with-deps` for the shared libraries) |
| `omniqa doctor`: `built before the last change` | a clone: `cd ~/omniqa && ./install.sh` after a `git pull` |
| `Cannot find package 'omniqa'` | run any `omniqa` command in the project folder: it links `node_modules/omniqa` again |
| `No "exports" main defined in …/agent-device/package.json` | the folder's `package.json` lacks `"type": "module"`; add it, or keep the project in a folder of its own |
| `stage plan needs OPENROUTER_API_KEY in .env` | put the key in the project's `.env` (section 4.3) |
| `… refused the key in ANTHROPIC_API_KEY (HTTP 401)` | the key is not one that API takes: `ANTHROPIC_API_KEY` holds an Anthropic API key, while an OpenRouter key goes with OpenRouter, `3` at the interview's provider question (`omniqa init --force` asks it again) |
| the shop: `EADDRINUSE` | `PORT=3001 ~/.omniqa/bun ~/omniqa/examples/shop/server.js`, and that url in the interview |
| a web step fails with `it is covered by …` or `intercepts pointer events` | something lies over the element: a notice every visitor answers is a step of the test before that one; a modal that only shows now and then is turned off by the environment's `cookies:` or `localStorage:` (section 5.3) |
| `could not log in as …: the login form is covered by …` | a notice a visitor answers before signing in: it is a step of the test before its `logIn` (`await agent.do("accept the cookie notice")`), and where it lies over the login page alone, the test opens that page first (`await page.goto("/login")`); `omniqa write --case <id>` writes the case again with it |
| a web test runs into its timeout at `page.goto`, or a step the model plans fails with `page.screenshot: Timeout …ms exceeded` | a web font whose host never answers (the load waits for the fonts the page asks for while loading, the model's screenshot for all of them): let the test machine reach the font host, or block it so the request fails fast |
| API tests time out or answer 403 on production | bot management: `api: { mode: page }` on that environment |
| logins demand a captcha on a test environment after a few wrong-password tests | ask the product team for a test captcha key (reCAPTCHA has one) or an exemption for test traffic; until then keep wrong-password cases few |
| `answered HTTP 402 (payment required)` | the provider's credit ran out: top it up, run the command again; finished work is kept |
| `the model provider at … could not be reached in 3 tries (…)` | no connection to the model provider, three times in a row; the words in brackets say why (a name that does not resolve, a connection that timed out or was refused). Check the connection, run the command again; finished work is kept |
| Windows host, native apps | agent-device documents no Windows host: run devices on a remote host or a cloud; iOS always needs a Mac ([devices.md](devices.md)) |

## 8. Security

- Secrets only in `.env` and in your CI's secret store. Nothing OmniQA writes holds a value: the config, `product.yaml`, the
  plan, the knowledge, `state.json` and the transcripts name env vars only.
- Every transcript under `.omniqa/runs/` redacts the values of the env vars the config names and the accounts' values.
- Tests and recordings hold none either: `omniqa write` and the sync's fixer refuse a step that quotes an account value or an
  env value the config names, and the evidence a session, a first run or a heal records has them as `[redacted]` (the
  replay checks the text around it).
- The agent never types a password: `logIn` signs in from `.env`, and on the web the executor's element table leaves
  password fields out, so it cannot type into one (a screenshot shows the field masked, as the browser draws it).
- Production: `tier: prod` explores like dev by default; `explore: false` makes it replay-only and `mutations: false`
  read-only, both enforced before a model is asked; `deny` lists keep the agent off urls and controls; the reviewer judges
  every heal; every step explored or healed there is noted as an `omniqa: explored on production` line, which the run's
  summary counts and `omniqa status` keeps; changes from a production-tier run reach git as pull requests only. With
  agentic runs (`replay: false`) the model acts on every step there on every run, behind the same gates, and each step
  is such a line.
- Throwaway accounts a test signs up are deleted after the test when the product has a self-deletion endpoint (the sign-up
  spec's teardown in the tier's `_auth.ts` (`tests/dev/api/_auth.ts`); a hand-written API test that signs accounts up calls `tearDown(api)` from
  `omniqa/test`); sign-ups are refused wherever mutations are off, on either tier.
- `omniqa mcp` speaks over stdio only; the plan and coverage pages bind `127.0.0.1`.
- The model provider sees page text, the element tables, screenshots of the pages under test, knowledge excerpts and test
  code, never the `.env` file. A value the product itself shows on a page (a signed-in user's email) reaches it as page text
  and in the screenshots; the knowledge files and the transcripts redact it. No transcript, recording or run summary holds
  the screenshots the model reads. A failed test still leaves its own images under `test-results/` (the failure
screenshot on the web; a native test's `screenshot.png`), which `omniqa init` gitignores.

## 9. What OmniQA does not do

- No ticket bot, issue-tracker or chat adapters, defect threads, GIFs; no Linear, Discord or Teams.
- No native Windows apps; no device cloud of its own; no hosted service or web UI.
- No decompilation of binaries or bundles: it reads the repositories you name and the running product. PDFs only through
  `pdftotext`.
- It does not test what it cannot reach: pages no link or seed leads to, flows behind a captcha, payments it must not make.
- It does not fix your product: a test that fails because the product broke stays red, and the report says why.
