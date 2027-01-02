# OmniQA reference

Every command, file and switch in detail. Start with the [README](../README.md) and the
[install guide](install.md); come here when you need the exact behaviour.

- [Commands](#commands) · [Model roles](#model-roles) · [QA agent](#qa-agent)
- [Onboarding and the test plan](#onboarding-and-the-test-plan) · [Plan review page](#plan-review-page) · [Coverage tree](#coverage-tree) · [Project README](#project-readme)
- [Test writer](#test-writer) · [API tests](#api-tests) · [Visual tests](#visual-tests) · [On a schedule](#on-a-schedule) · [In Docker](#in-docker) · [Knowledge base](#knowledge-base)
- [Environments and tiers](#environments-and-tiers) · [Where tests live](#where-tests-live-and-what-a-run-takes) · [Test accounts](#test-accounts) · [Hosts the product links to](#hosts-the-product-links-to) · [Agentic runs and cached runs](#agentic-runs-and-cached-runs) · [What a run prints](#what-a-run-prints) · [The report of a failed run](#the-report-of-a-failed-run) · [A step's reaction](#a-steps-reaction) · [What the executor sees](#what-the-executor-sees)
- [Mobile web](#mobile-web) · [Firefox](#firefox) · [Native apps](#native-apps-device-projects) · [Changelog maintenance](#changelog-maintenance-omniqa-sync-omniqa-serve) · [Proposed tests](#proposed-tests) · [MCP](#mcp)

## Commands

| Command | Does |
|---|---|
| `omniqa init [folder]` | in the current folder, or in `folder` (created with its parents; the output ends with `cd <folder>`): the interview (environments with tiers, repos, the tests you already have, docs, scope, native apps, models, notes for the agents; no account: the plan stage looks for them, [test accounts](#test-accounts); in seven numbered parts, each question a block with its title, what the answer is for, its choices in a column and the answer Enter takes in brackets, each model role with what it does; laid out to the terminal's width, 100 columns at most, with colours at a terminal only and none under `NO_COLOR`; what it wrote is then listed in two columns, each file with what it is and its notes under it, and what the files ask of you (a secret to add, a setting to flip) as a numbered To do) that writes `omniqa.config.ts`, `.omniqa/product.yaml`, `.env.example`, `.mcp.json`, a `README.md` about the product ([project README](#project-readme)), the CI files at the repository root (`--ci github\|gitlab\|none`: `.github/workflows/omniqa.yml`, or `.omniqa/ci/gitlab-ci.yml` with an including `.gitlab-ci.yml`; that file has a job per tier, `dev` and `prod`, which runs nothing and starts the tier's own file, `.github/workflows/omniqa-<tier>.yml` or `.omniqa/ci/<tier>.yml`, with a job per test type: `e2e`, and `api` with `scope.api`; a job runs `omniqa test <tier> <type> --pass-with-no-tests` in the project's folder, the jobs start together, and only `e2e` can push; on GitLab the interview asks the tags of the project's runners (`--runner-tags team_runner,docker`; none by default) and every job a runner takes names them (`tags:`), since a GitLab whose runners take no job without a tag never starts one that names none; a tier whose environments all run on this machine, `localhost`, gets no job and no file, with a line under the CI file, and one whose first environment does names another: `omniqa test dev e2e --env staging`) and, when a `repos:` entry is a GitHub or GitLab url, the `changelog` block and the deploy job (`.github/workflows/omniqa-deploy.yml`, or an `omniqa deploy` job in `.omniqa/ci/gitlab-ci.yml`) that the product's deploy pipeline starts with one `curl`; the interview then asks where the product is deployed from (GitHub Actions, GitLab CI, or elsewhere: a script, a server, by hand; the product repository's host by default) and, under the listing of the files, init prints the three setup steps of the deploy flow (the secrets of the QA repository, each explained; `OMNIQA_TRIGGER_TOKEN` and the `curl` for where the product deploys from; a first run by hand), which `omniqa doctor` prints again ([changelog maintenance](#changelog-maintenance-omniqa-sync-omniqa-serve)); `.omniqa/serve/compose.yaml` ([in Docker](#in-docker)), a git repository when the folder is in none (`main`, or `init.defaultBranch`; nothing committed), then the planning stages; resumes at the first unfinished stage, and on a project past its plan goes back to the plan stage for accounts added since ([test accounts](#test-accounts)); `--yes` scaffolds with defaults and stops (`--url` and `--prod-url` take the url where the product is running, never an `example.com` host; `--repo <path\|url>`, repeatable, names the repositories, and `--deploy-from github\|gitlab\|other` answers where the product deploys from, which needs a `--repo` url on GitHub or GitLab); `--pages` (or the interview's question after CI) publishes the scheme page on the host's Pages: `.github/workflows/omniqa-pages.yml`, or a `pages` job in `.omniqa/ci/gitlab-ci.yml`, with the setting to flip said under To do and the site linked from the README; `--jobs` adds the CI job a project set up by an older OmniQA is missing (the one that writes the tests chosen on a pull request) and changes nothing else |
| `omniqa add api` | a testing kind turned on in a project `omniqa init` has finished (before that: `omniqa add: this project's setup is not finished (stage plan): run omniqa init`), with what the kind needs, each step only where it is still missing, so a run that stopped is continued by the same command and a setting made by hand gets the rest: `api` (`scope.api`; while the plan has no api case, one planner round on top of the plan as it stands, under the plan stage's header, with the feedback `API tests were added to the scope: plan the api cases the endpoint map allows, and keep every case of the plan as it is`, which needs the writer's and reviewer's keys in `.env` and a plan (`no plan at tests/plan.md; run omniqa plan`); then one line says what the round did to the cases that were there, `omniqa add: the round planned 1 api case; every other case is as it was`, or the cases it dropped, retitled or changed, and where it planned no api case, the planner's reason; the earlier approval is taken back before the round, a round that fails puts the plan file and its state back, approval included, and a round that leaves the plan's body as it was gives the approval back and asks nothing; the accounts the plan was made with are left as they were, so an account added since is still owed its cases, which `omniqa init` plans; then the `approval` stage, page or question, where a declined approval leaves a draft, says what the next run does (`omniqa add api asks for the approval again, then writes the api cases.`) and ends the api work, not the run; then `omniqa write --type api`; an `api` job in each tier's CI file). `api` and `visual` are the kinds the command takes: without a kind it prints the usage and exits 1, and another word is refused (`omniqa add: unknown kind "e2e": api and visual are the kinds it takes`). The setting comes first, edited on the line `omniqa init` writes (the `scope` object on one line, or init's commented line where the file has no live `scope`): the edit is tried before any file is written and the file is loaded again after it, so a file the command cannot edit that way is left as it was and the command stops with the line to write (`omniqa add: could not set api in the scope of omniqa.config.ts: write scope: { api: true } there, then run omniqa add api again`); a config or a `product.yaml` that does not load stops it with the file named. Then the CI files `omniqa init` writes for the tests (`.github/workflows/omniqa.yml` and a tier's `omniqa-dev.yml` and `omniqa-prod.yml`; or `.omniqa/ci/gitlab-ci.yml` and a tier's `dev.yml` and `prod.yml`; `omniqa-deploy.yml` and the job that writes the tests chosen on a pull request are not touched), rendered for the environments `product.yaml` has now and passing the variables of the test accounts; where an environment's name is one a CI job cannot take (letters, digits, `.`, `_` and `-` only), they are rendered for the environments init was answered with, with a note. A file is replaced without a question where it is what OmniQA writes for init's stored answers, with the environments init was answered with or as they are now; one changed since is asked about (`.github/workflows/omniqa-prod.yml was changed since OmniQA wrote it.`, `1` replace it with OmniQA's file, `2` leave it and print the job to paste; Enter, or input that ends, leaves it); one with changes that are not committed and one git does not keep (no repository, or ignored) are left without the question, with the kind's job printed (`Its api job, as OmniQA writes it:`); one that already holds that job is done. The file that starts the tiers decides for a tier's file that is not there: the tier's file is written where that file starts it, and left out where that file is gone (a project that moved off this CI) or left as it is. That file is itself asked about where it does not start the tier's file a job goes into: a project set up before the tiers had files of their own, whose one workflow is then replaced by the files above or left as it is, the tiers' files then not written, and a tier that came since init. What is OmniQA's own among these files is written as init writes it now, so one tier's jobs are not left without a variable the other tier's were given. A project that keeps no answers of init has its CI files left, with a note. The stored answer in `.omniqa/state.json` (`api`) follows the setting once the CI files are through. What changed is listed under `Changed`, then the notes (a secret a written file reads that it did not, with where it is set); a run that changed a file of the project ends with the To do `commit and push what changed (git status shows it)`, and one that found nothing missing says `omniqa add: nothing to do: api is set up`. There is no `omniqa remove`: off is an edit of the same line |
| `omniqa add visual` | the [visual tests](#visual-tests) turned on in a project `omniqa init` has finished: `scope.visual` on the line init writes (as `omniqa add api` sets `api`), `.omniqa/visual-pages.yaml` where it is missing, from two questions (the pages: `1` every page of the product's sitemap, the default; `2` only the pages listed in the file, the start page to begin with; their devices: `1` desktop, the default, `2` mobile, `3` both, kept as the file's `devices:`, and a device whose project the config has commented, as init writes it, is turned on there and checked by loading the file again, else its line is a To do) and with the `timezone:` of the machine, `.omniqa/visual/` in `.gitignore`, and the visual roles at the top of the `models` block, as init writes them ([model roles](#model-roles)), where the config names none of them (checked by loading it again; a file it cannot edit that way is left as it was, the lines printed to paste and a To do to paste them); then where the tests run (`1` this machine, the default; `2` Docker, with `.omniqa/serve/compose.yaml` where it is missing: [in Docker](#in-docker)), the note on `.omniqa/visual-hooks.ts` (`A cookie bar, an age gate or a popup that the environment's cookies and localStorage cannot close is closed by code in .omniqa/visual-hooks.ts before each capture: ask omniqa chat to write it.`) and the To do: the list to fill in where one was chosen, the key of the visual roles' models where `.env` has none (`add OPENROUTER_API_KEY=<your key> to .env: the visual tests' models; a key is made at openrouter.ai/keys`), at a terminal each project whose start page still shows a cover (a dialog, a layer over half the screen, or a bar at the bottom or in the middle with a sentence and a button; nothing where `.omniqa/visual-hooks.ts` exists or the page does not open in 30 s), `omniqa test visual`, which takes each page's baseline on its first run on the machine (not for Docker), the times of the [schedule](#on-a-schedule) where the pages file has none, `SLACK_WEBHOOK_URL` (the name `notify.webhookEnv` gives) where `.env` has none, `omniqa serve`, which runs the schedule, or for Docker its steps (Docker on the machine, a clone with `.env` on another one, `rm -rf .omniqa/visual` where baselines were taken here outside Docker, `docker compose -f .omniqa/serve/compose.yaml up -d`), and the commit. No CI job: the baselines are the machine's. A run with nothing missing says `omniqa add: nothing to do: visual is set up` |
| `omniqa plan` | the planning stages on an existing project: groundwork, planner and reviewer, approval, keys gate; `--feedback "<text>"`, `--approve` |
| `omniqa plan review` | `tests/plan.md` as a page in your browser: uncheck what should not be covered, rename a tag, switch the devices an e2e case runs on, add feedback, Apply; `--static` writes `tests/plan.html`; `--port`, `--timeout <minutes>` |
| `omniqa plan add "<suite-slug>: <title>"` | append a planned case (ids continue the suite's numbering, a new slug creates the suite), anchored in one planner round; `--type`, `--tier` (one), `--tag` (repeatable), `--device <project>` (repeatable: the devices an e2e case runs on, the plan's own where it is left out), `--priority`, `--note`; prints the `omniqa write --case` command |
| `omniqa write` | the test writer: one `test()` per planned case, walked in a browser session on its own tier (a prod case on a production-tier environment that explores) and on the first of its devices, run once there and then on each other web device of its row (a test is kept once it passed on all of them), judged by the reviewer; `--suite`, `--case`, `--priority`, `--tier`, `--type`, `--env`, `--project` (the one device to write a case on, which its row must name), `--budget N`, `--persist` / `--no-persist`, `--dry-run`; `--selected` writes the tests ticked under "Proposed tests" on the open pull request of the branch under test, marks the unticked ones skipped and replaces that section with what became of each ([Proposed tests](#proposed-tests)) |
| `omniqa steps` | the [steps files](#steps-files) of the tests a project has already: where two or more approved e2e tests of a tier have the same two or more steps in a row, word for word, the steps become a steps function in `tests/steps/<group>.ts` that each of them calls, as `omniqa write` does for a test it has just written; what the tests recorded moves with the steps, a new function's name is the one model call, and each changed test is run once on every device it replays on with a limit of no model call (on production too), a group of tests with one that does not pass put back as it was; `--dry-run` says what would be made and changes nothing, `--env <name>`, `--persist` \| `--no-persist` (default: on in CI) |
| `omniqa knowledge build` | the knowledge base: repo maps with their dissection and an analyst summary, docs in full, a crawl of the dev tier (else of the production tier) as a guest and as each account with network capture, `xref.md`, `scheme.md` behind the reviewer, the index; one line per pass; `--skip-crawl`, `--skip-static` (each keeps what an earlier build made of that pass), `--budget N` (default 80 model calls), `--env <name>` (the environment to crawl) |
| `omniqa knowledge review` | re-run the reviewer on the current `scheme.md`; `review.md` and the state follow |
| `omniqa test` | the suite on OmniQA's runner (one process per spec file, fresh fixtures per attempt): each test under its file with its time and its model calls, then a summary with each failure's reason, the flaky tests, what a call limit left unrun, the counts and the model calls in all ([what a run prints](#what-a-run-prints)), and where a test failed [a report](#the-report-of-a-failed-run) in `report/` with a page per kind of test and a failed e2e test's steps, frames and their animation; the words `dev` or `prod` (the tier: its tests, on the first environment of that tier unless `--env` says otherwise; `--tier dev\|prod` says the same), `e2e`, `api` (only the tests of these kinds, by their file's suffix), `visual` (the [visual tests](#visual-tests), alone where it is the only kind named; with no kind, file or tag named they run after the others where `scope.visual` is on) and `@name` (only the tests that carry the tag, a `test.describe` block's tags included; several tags, like several kinds, mean any of them), in any order, each narrowing the run further, as a `--grep` beside them does; a folder called like a word is written as a path (`./dev`); `--env`, `--replay` / `--no-replay` (cached or agentic for this run), `--max-calls N`, `--heal`, `--allow-explore <env>`, `--rerecord <step>` ([a step recorded anew](#a-step-recorded-anew)), `--project`, `--persist` / `--no-persist`, `--scheduled`; the runner's own `--grep`, `--grep-invert`, `--workers`, `--retries`, `--repeat-each`, `--timeout`, `--reporter list\|line\|dot\|json`, `--headed`, `--debug`, `--list`, `--group <name>` and `--groups` ([groups](#where-tests-live-and-what-a-run-takes)), `--shard i/n`, `--max-failures`, `-x`, `--screenshot`, `--pass-with-no-tests`; files or directories narrow the run; a run in which no test ran says why, and exits 1 where a file, a word or a pattern that was named (a kind, a tag, the tier, `--grep`, `--grep-invert`) matched nothing, unless `--pass-with-no-tests` says that no test is fine (the jobs `omniqa init` writes say so: a tier may have no test yet); after the run `tests/coverage.md` and the README block are refreshed with the tests on disk and the last results, and persisted with the heals and the new recordings (a run that healed and recorded nothing persists nothing: its results are no change of the tests; a run of one group, `--group`, persists its recordings alone); after the counts each failed test is listed with its reason, and in GitHub Actions each failure is also an error annotation on its test file (the Checks tab and the pull request show it) and the run writes a job summary (the counts, the failures with their reasons, the flaky tests, the heals, what was persisted); the commit or pull request a run persists leads with the counts and the failures, its title counting the failed tests. A run in which no test ran ends `0 passed` and exit 0 (a project without tests is no failure) and says why on stderr: no test file, no test that matches the `--grep`, or `test.only(` in a file, which the run names since it leaves every other test out |
| `omniqa visual report` | `.omniqa/visual/` served on 127.0.0.1, the latest visual run's report of each project opened in your browser, where Accept and Accept selected replace a changed page's baseline with its capture from that run ([visual tests](#visual-tests)); `--env <name>`, `--project <name>` (repeatable), `--port <n>`; Ctrl-C stops it. Without a run: `omniqa visual report: no visual run in .omniqa/visual yet: omniqa test visual takes one`, exit 1 |
| `omniqa generate` | a quick suite outside the plan: `agent.do` tests from the crawl (`--from-crawl`), a markdown spec file (`--from-ticket <file.md>`) or a sentence; run once, failures dropped. `omniqa write` is the way to write the plan's cases |
| `omniqa ingest <repo>…` | `.omniqa/knowledge/repos/<name>/map.md`, incremental by commit, and `docs/<name>/` from the repository's top-level README.md and the markdown under its `docs/`, incremental by content hash (a file a `docs:` entry of `product.yaml` names is left to that entry) |
| `omniqa crawl` | read-only crawl into `.omniqa/knowledge/crawl/*.md`, logged in as the crawl account, diffed on re-crawl; a walk that cannot be made (the base url does not load, its start page answers a 4xx or a 5xx or sends the visitor to another site, `crawl.exclude` or the deny list keeps the crawl from it, the account has a password and does not sign in) writes nothing, keeps the earlier crawl, says why and exits 1 |
| `omniqa index` | rebuild `.omniqa/index.sqlite` (also done before every `omniqa test` and before the tests of every `omniqa sync`) |
| `omniqa status` | environments with tiers, projects, every test file with its titles and recorded steps, the knowledge base and its index with the knowledge commit, the scheme state and the section counts, the plan (suites, cases by tier, priority and type; written, skipped and needs-human per suite and tier; approved or draft), the last runs, the last sync with its counts, the pending changes, the coverage counts line; `--json` |
| `omniqa coverage` | what is covered: scheme part → feature → test file → test with status, tags, recorded steps and last result, why a case needs a human, the uncovered parts, routes and endpoints, the counts; at a terminal as a page in your browser, a card per tier, then per kind, then the tests by tag with an Add test form per group (`--page` asks for it anywhere), else as the tree (`--tree` at a terminal; a piped or redirected output, CI, `OMNIQA_NO_OPEN=1`, `--tier` and `--feature` get it); `--json`, `--md` (`tests/coverage.md`), `--port`, `--timeout` |
| `omniqa scheme` | the product scheme as a page in the browser, `.omniqa/knowledge/scheme.html`, written without a model call from `scheme.md`, the repo maps, the crawl and the plan: the tiers (frontend, backend, datastore, third party) as blocks on a board (fitted to the window as it opens; a scroll or a pinch zooms it, a drag moves it, `Fit` brings the whole back), each opening into its parts with the arrows between them, each part into what it does, who it talks to and why, its pages and routes, the endpoints it serves, its entities and its tests with their status; refreshed wherever the README block is and committed with it; `--no-open` writes it only |
| `omniqa doctor` | Bun, config and `product.yaml` load, the env var each model role needs (names, never values), the pinned Chrome for Testing (installed and starts) and the tier of each web project (what a descriptor emulates; the pinned Firefox, installed and starting, of a project on a Firefox descriptor; `adb`, the device and Chrome's version of an `android` project), agent-device with the device and the app of each device project (a browser app's line names its tier), the git remote (a repository without one yet is information, not a problem: `git remote add origin <url>` before the first persisting run) and the git-host tokens when persistence or a changelog is configured (with a changelog also, as information, whether `PRODUCT_REPO_TOKEN` and `SLACK_WEBHOOK_URL`, or the names `changelog.tokenEnv` and `notify.webhookEnv` give instead, are set), index and `.omniqa/instructions.md`; exit 1 with the problems. With a changelog it ends with the three setup steps of the deploy flow as `omniqa init` printed them, the QA repository's path read off the remote and where the product deploys from off the stored answers. In a folder without `omniqa.config.ts` it checks the machine instead (Bun, the omniqa build and whether it predates the sources, the pinned Chrome, git, what native apps need on this host, the model key the default config reads) and ends with `run omniqa init here to start a project`; with a deploy job and without the job that writes the tests chosen on a pull request, one more line names `omniqa init --jobs` |
| `omniqa migrate` | moves a project written for the Playwright runner: relative imports in the test files get their `.ts` extension (the form OmniQA writes them in), types imported from `@playwright/test` come from `omniqa/test`, init's `playwright.config.ts` is deleted, and the lines using what the runner does not offer (`expect.soft`, `toHaveScreenshot`, `toMatchSnapshot`, `toMatchAriaSnapshot`, `test.describe.configure`, `test.slow`, `beforeAll`, `afterAll`) are listed; `omniqa doctor` points at it while something is left |
| `omniqa install [firefox]` | downloads the Chrome for Testing build this OmniQA pins (`packages/browser/browsers.json`) into `~/.cache/omniqa/browsers` (`OMNIQA_BROWSERS_PATH` overrides it) and unpacks it, or with `firefox` the pinned Firefox release from Mozilla's archive (the gecko tier, below); the pinned Firefox is checked against the sha256 pinned beside its version (Mozilla's own checksum), and a download that does not have it installs nothing; `--with-deps` installs the browser's shared libraries on Ubuntu and Debian through `sudo apt-get`; `--force` downloads again. The tests, the crawl, the knowledge build, the plan, the sync, the writer and the MCP session run on it through `@omniqa/browser` (contexts, pages, frames, navigation, network, screenshots, keyboard and mouse, locators and Playwright's action loop, emulation) |
| `omniqa update` | updates this OmniQA to the newest release: `omniqa <version> is the latest` when it is the newest; otherwise `omniqa <version> → <newest>`, then the newest release's `install.sh` (which names its version), run on the folder this OmniQA is installed in as the install line runs it: `~/.omniqa`, or the folder `OMNIQA_INSTALL` names; `OMNIQA_RELEASE_URL` a folder that holds a release's files in place of the newest release's address. Run from a clone, it says that a clone updates with `git pull` and `./install.sh` and changes nothing |
| `omniqa ask "<question>"` | one question to the QA agent (below) |
| `omniqa chat` | a conversation with the QA agent; `/status`, `/runs`, `/quit`. At a terminal each tool prints dim under the question as it starts, and a status line shows what the agent is doing (thinking, or the tool that runs) until the answer |
| `omniqa sync` | the maintenance pipeline: `--suite` (a deploy, what the deploy job runs: the whole suite of the environment first instead of the impacted cases, then the passes; alone, `--to` is the head of `changelog.branch` through the host, or the HEAD of a local `repos:` path, and `--env` the first production-tier environment, else the product's default environment), `--to <sha>` (`--from` defaults to the last synced commit, else the knowledge commit), `--from <sha> [--to <sha>] [--repo <name>]`, `--poll`, or the pending webhook changes; `--dry-run`, `--budget N` (default 150 model calls; the test runs are outside it), `--env <name>` (the environment the deploy landed on: the suite, the crawl and the production-only cases), `--persist` / `--no-persist` (below) |
| `omniqa serve` | where `changelog` is set, the change webhook listener, job queue and workers, each job an `omniqa sync` (below); where `.omniqa/visual-pages.yaml` has a `schedule:`, the visual tests at its times, their reports served with Accept and a Slack message after each run ([on a schedule](#on-a-schedule)); one of the two at least; in Docker, `.omniqa/serve/compose.yaml` ([in Docker](#in-docker)). `--port`, `--host`, `--report-port`, `--report-host` |
| `omniqa mcp` | the same tools for an IDE agent over stdio (below) |

```bash
omniqa init                                       # the interview, the plan, the knowledge base, the review page, the suites
omniqa plan review                                # uncheck what should not be covered, then Apply
omniqa write --priority P0 --tier dev             # the P0 cases that run on the dev tier, budget 480 model calls a case (three rounds of 160)
omniqa test                                       # the dev tests (tests/dev) on the first dev environment, replayed from their recordings: no model call and no key, unless a step misses
omniqa test dev --env staging --no-replay         # the same tests on staging, agentic: about 2 to 4 model calls per e2e test
omniqa test prod                                  # the prod tests (tests/prod) on the first production environment, replayed there too (with explore: false a miss fails and nothing heals)
omniqa test prod api @auth                        # of those, the API tests tagged @auth
omniqa test --env production                      # the prod tests: an environment's tier is the folder a run takes
omniqa test tests/prod/e2e/landing.e2e.ts         # one file, on the environment of its folder's tier
omniqa test --max-calls 200                       # stop cleanly at 200 model calls and list what did not run
omniqa test --persist                             # commit healed recordings on the branch under test (on by default in CI); PR when protected
```

Persistence reads `persist.protectedBranches` (default `main`, `master`) and
`gitHosts.github` / `gitHosts.gitlab` (`url`, `tokenEnv`) from
`omniqa.config.ts`; tokens come from the named environment variables and are
never logged. A GitLab whose `url` the config does not give is the one the project is on: a GitLab job's own server,
else the host of the `origin` remote where its name says GitLab (for the product's repository, of its `repos:` url),
and gitlab.com only then. So a project on a GitLab of its own needs no `gitHosts` line in CI, and its token is not sent to
gitlab.com; a GitLab on another port, or one whose name does not say GitLab outside its own jobs, is named by
`gitHosts: { gitlab: { url: "https://code.example.com:8443" } }`. A folder that is no repository, a repository without a commit and one without a remote (what
`omniqa init` makes, before its first push) persist nothing: one line says so, what changed stays in the work tree, and
the run's exit is its tests'.

A run leaves its JSON report at `test-results/omniqa-run.json` (the shape of Playwright's JSON report; `omniqa status`
and the run summary read it); `OMNIQA_JSON_OUTPUT_FILE` names another path.

A command that drives a browser itself (a crawl, a knowledge build, a sync, the MCP server) gives up one the
page left unanswered for two minutes and ends saying which: its script is busy for good, or something of the browser's
own holds the page. `OMNIQA_ANSWER_TIMEOUT` sets another limit in milliseconds (`0`: none). A call to agent-device (a native app, a
browser app on a device) has the same two minutes, and the same variable, on top of the wait the call names itself (a
simulator's cold boot): a device that stops answering ends the call with `agent-device <call> gave no answer within …`. A test has its own timeout
instead (`--timeout`). A crawl that a page cuts short this way names the page and writes nothing, so the earlier crawl
stays whole.

A driven browser follows no link to another application (`tel:`, `mailto:`, an app's own scheme): Chrome would ask in a
prompt of its own that nobody can answer and that holds the tab from then on. The click's handlers run and see
`defaultPrevented` set; nothing else happens. A click none of whose events arrive (a tab held by such a prompt after
all: a script that sends the tab there itself, or on Chrome a sign-in a fetch or an image asks for) fails at once and
says so. Other keys of `omniqa.config.ts`:

| Key | Default | Effect |
|---|---|---|
| `testDir` | `tests` | where the tests, their recordings, the plan and the coverage live |
| `testIdAttribute` | `data-testid` | the attribute read as an element's test id in recordings an earlier version made: an action's element is still found by it, and the block of [an assert that waits](#what-the-executor-sees) still told by it. Nothing recorded now keeps one ([how a recording names an element](#how-a-recording-names-an-element)) |
| `scope` | `{ e2e: true, api: false, visual: false }` | the kinds of tests that are planned and written; `e2e` is always on (a `false` there is read and changes nothing); on a project that exists, `omniqa add api` and `omniqa add visual` set `api` and `visual` with what each kind needs |
| `engines` | `["web"]` | the one value this version takes; a native app is a project with a `platform` ([docs/devices.md](devices.md)) |

At a terminal, a command's progress (every kernel step, session step, crawled page and line of a test run, which a
writer run produces by the hundred) shows on one status line at the bottom of the screen, rewritten in place with a spinner
and the seconds since the last step; what was done and any warning print above it. In a pipe or in CI the same lines go to
stderr under the command's name (`omniqa init:`, `omniqa write:`), and the transcript under `.omniqa/runs/` has every step
either way.

### Model roles

`models` in `omniqa.config.ts` names a model per role; unset roles fall back to `default`:

| Role | Used by |
|---|---|
| `executor` | the step executor and the assertion verifier (`agent.do`, `agent.assert`) |
| `reviewer` | the heal verdict, and every reviewer of the kernel's creator and reviewer loop (`explain_run`, the plan reviewer, the knowledge reviewer, the test reviewer of `omniqa write` and of the fixer in `omniqa sync`) |
| `writer` | the planner (`omniqa plan`, and the cases `omniqa sync` adds for new routes), the test writer (`omniqa write`), the fixer (`omniqa sync`), `omniqa generate` and `omniqa ingest --deep` |
| `analyst` | the knowledge creator (`omniqa knowledge build`: the scheme; `omniqa sync`: the statements a change touched) and the overview of each repository map the build writes |
| `chat` | the QA agent (`omniqa ask`, `omniqa chat`, `omniqa_ask`) and `agent.ask()` |
| `visual` | the judge of a changed page in a [visual run](#visual-tests) |
| `visualProber` | the judge's checks: whether an element said to be added or removed shows in the other capture; the notes of the regions the verdict did not name |
| `visualConfirmer` | confirms what the prober saw, and answers where the prober could not |

The shipped defaults (`omniqa init`), on Anthropic's API: `default` on Sonnet 5.5 (`claude-sonnet-5-5`; a model written without
`apiKeyEnv` reads `OPENAI_API_KEY`, or `ANTHROPIC_API_KEY` for anthropic) at effort `high`, an `executor` on the same model at
effort `medium` (one action or one verdict a call, where more effort buys nothing measurable; the writer's long tool loop and the
reviewer's judgment keep `high`) and a `reviewer` on Opus 5.5 at `high`, all written so they show. Through OpenRouter
(`--provider openai-compatible` writes its url, `OPENROUTER_API_KEY` and its models unless `--base-url`, `--key-env` or `--model`
names another): `default` on Kimi K3.1 Pro (`moonshotai/kimi-k3.1-pro`) at effort `high`, which every role but two runs on,
an `executor` on DeepSeek's latest Flash at `high` (`~deepseek/deepseek-flash-latest`: a small model that reads images, OpenRouter's name for the newest of DeepSeek's Flash line) and a `reviewer` on Opus 5.5 (`anthropic/claude-opus-5.5`) at `high`; OpenAI's url (`--base-url https://api.openai.com/v1`)
suggests GPT-6.1 Sol as Anthropic's API does Sonnet 5.5 (the executor at `medium`), with a GPT-6 Astra reviewer, and another url suggests none, so `--yes` needs `--model`
there. The interview asks for each role, showing the model and the effort Enter writes. `--model` names the default model
alone, without an effort or the reviewer. An OpenAI-compatible request caps the answer with `max_completion_tokens`, which
OpenAI's reasoning models take instead of the deprecated `max_tokens`, and goes over HTTP/1.1, a call holding its connection
alone: over one HTTP/2 connection kept to a host for every call, OpenRouter stopped answering a long run's calls. The v1 names `generator` and `ticket` still load, as `writer` and `chat`,
with a one-line deprecation warning.

An answer that cannot be used ends no run by itself. One cut off at the output limit, against which a model's reasoning counts, is asked for once more with twice the room. One that came without content, an HTTP 200 whose message has nothing in it, is the provider's hiccup: a call to an OpenAI-compatible API asks again as after a 429 (2 s and 4 s apart, three tries in all, the tokens of an answer thrown away counted with the call's) and fails with `returned no content in 3 tries` when none has any. And a step of a test whose model answered what it cannot use (cut off at twice the room too, not JSON, not what the schema asks for) puts the same request once more, a model call like any other; a second such answer fails the step.

A model may name a `fallback`, another model of the same provider and key: `reviewer: { provider: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", model: "anthropic/claude-opus-5.5", effort: "high", fallback: "anthropic/claude-opus-4.8" }`. The fallback is asked once when the first model declines a request or its provider fails on it (a 5xx): through the provider's own mechanism where it has one (Anthropic's `fallbacks`, OpenRouter's `models`), else by one more call. A model that declines is an outcome of the call, never retried on the same model: an agent of the kernel records the step as declined and goes on, and ends its run when two steps in a row are declined. Each answered call names the model that answered.

`fallback` may also be a list: the models asked in turn whenever the one before gave no usable answer (an error, a decline, no answer by its deadline, an answer that is not what the schema asks for), each with its own `effort`, `hosts` and `deadline` and the role's provider, base url and key. What no model of the list can change ends it at once: a 402, a provider out of reach, a refused key. A model may also say `hosts`, the OpenRouter providers that may serve it, tried in that order and only where they take every field of the request (OpenRouter's `provider.only`, `order` and `require_parameters`; another API ignores it), and `deadline`, the seconds it has to answer, its retries included, after which the call ends without an answer. `effort: "none"` turns reasoning off (`reasoning: { enabled: false }` to OpenRouter, `reasoning_effort: "none"` to another OpenAI-compatible API, no effort to Anthropic's). The visual roles, as `omniqa init` and `omniqa add visual` write them where the visual tests are on, whatever the provider of the other roles:

```ts
visual: { provider: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", model: "~deepseek/deepseek-flash-latest", effort: "low", hosts: ["inference-net/fp8", "pareto-inference/fp8", "primalabs"], deadline: 125,
  fallback: [
    { model: "~deepseek/deepseek-flash-latest", effort: "none", hosts: ["deepinfra"], deadline: 95 },
    { model: "~moonshotai/kimi-latest", effort: "low", hosts: ["parasail", "atlas-cloud", "streamlake"], deadline: 125 },
  ] },
visualProber: { provider: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", model: "~deepseek/deepseek-flash-latest", effort: "none", hosts: ["deepinfra"], deadline: 50 },
visualConfirmer: { provider: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", model: "~moonshotai/kimi-latest", effort: "low", hosts: ["parasail", "atlas-cloud", "streamlake"], deadline: 65 },
```

The interview asks for them after the other roles, Enter keeping each line; another model, or another effort, writes that
model of the provider above, as the other roles' lines are. `.env.example` then has `OPENROUTER_API_KEY` beside the project's
own key.

Every call sends the role's system prompt (the skill, the product summary, the project instructions) marked for the
provider's prompt cache (`cache_control: ephemeral` on the system text, which Anthropic's API honours, and OpenRouter for
the Anthropic models it serves; any other OpenAI-compatible host gets the request as before), so the calls after the first
read it from the cache at a fraction of the input price. An agent that works in steps (the planner, the test writer, the
knowledge build, the chat) sends its task and every step so far again with each call: each of them goes out as a block of
its own with the newest marked, so a call reads all that the calls before it sent from the cache and pays in full for its
one new step (on Sonnet 5.5, a round of six calls read 80% of its input from the cache instead of 68%, and a call cost
the same at the sixth step as at the second where it had cost three times as much). The mark goes where the system
text's goes, and a model whose provider caches by itself (Kimi) reads what it read before. One kind of call is left as
it was: the executor's and the verifier's, whose user message is another page and screenshot every time. The token counts the provider reports come back with every answer: each
`step` line of a transcript under `.omniqa/runs/` carries `tokens` (`input`, every input token; `output`; `cacheRead` and
`cacheWrite`, the part of the input the cache served or stored), and the summary line of `omniqa write` ends with the
run's tokens in, read from the cache, and out, summed over the writer's, the session's and the reviewer's calls (the first
runs' calls are made by the runner's test processes, which report their count, not their tokens). `cacheRead` stays 0 when the
system prompt is under the provider's minimum cacheable length (about a thousand tokens on Claude) or the host ignores the
mark.

Through OpenRouter a model is served by several providers, each with a prompt cache of its own, and a request that lands
on another provider than the one before reads nothing from a cache. So every request of one command carries the same
random `session_id`, by which OpenRouter keeps them on the provider that answered first (it moves them itself when that
provider fails; the first call after a move reads nothing, the next ones do again). The id says nothing of the project,
and no other host is sent one.

The executor and the verifier read a screenshot of the page with every call ([what the executor sees](#what-the-executor-sees)),
so the `executor` model, or `default` when no `executor` is set, must read images. One that does not fails the step on its
first call: `the executor model llama3.1 answered HTTP 400 to a request with a screenshot: the executor role needs a model that
reads images (set models.executor in omniqa.config.ts); …`. `maxImageEdge` on a model is the long edge, in pixels, its
screenshots are scaled down to (default 1920); one whose base64 is still over 5 MB, the most Claude on Amazon Bedrock takes,
is taken again with a shorter edge. A model resizes an image over either of its own limits, the long edge and the
visual tokens (one per 28 × 28 pixels), and its points would then shift: current Claude models read up to 2,576 pixels and 4,784
tokens as they are, so 1920 fits at any aspect ratio and a full-HD desktop goes out unscaled, while Opus 4.6, Sonnet 4.6 and
older stop at 1,568 pixels and 1,568 tokens, which 1092 fits at any aspect ratio:

```ts
executor: { provider: "anthropic", model: "claude-sonnet-4-6", maxImageEdge: 1092 },
```

A screenshot costs about one input token per 28 × 28 pixels: roughly 1,200 tokens at 1280 × 720 and 2,700 at 1920 × 1080.

## QA agent

`omniqa ask "what is covered and what failed last?"` and `omniqa chat` run the QA agent: the `chat` role on the agent
kernel, with the shipped skill `skills/qa-agent.md` as its system prompt plus a summary of `product.yaml` (environments
with tiers, projects), of `.omniqa/state.json` (last runs, knowledge, pending changes) and `.omniqa/instructions.md`. Each
step is one model call that picks a tool or answers; the tools are read-only apart from `run_tests`:

| Tool | Does |
|---|---|
| `status` | the same data as `omniqa status` |
| `search_knowledge(query, limit)`, `read_knowledge(path)` | hits from the knowledge index, then a file under `.omniqa/knowledge` (nothing outside it) |
| `list_tests()`, `read_test(path)` | the test files with their titles and recorded steps, then a file under the test directory (nothing outside it) |
| `run_tests({ project?, env?, files?, heal? })` | `omniqa test` as a child; returns the run summary. `heal` on a production-tier environment whose `explore` is off is refused unless you confirm it in `omniqa chat` |
| `explain_run(index?)` | an explanation of a recorded run from its summary, the JSON report and the heal log, drafted by the `chat` role and checked by the `reviewer` role with `skills/review-answer.md` (up to three rounds; "needs a human" when none is approved) |
| `read_plan()` | `tests/plan.md` with its counts and whether it is approved or a draft |
| `read_coverage({ feature?, tier? })` | the coverage tree (the test files first, then the plan and the last runs), the uncovered parts, routes and endpoints, the counts; the skill tells the agent to answer "what is covered" from it |
| `read_scheme()` | `knowledge/scheme.md` with its state line (approved, draft or needs a human, and the knowledge commit it describes); the skill tells the agent to read it first when asked how something works and to cite the scheme, `xref.md`, `api/endpoints.md` and the crawl pages by file and section |
| `read_endpoints({ prefix? })` | `api/endpoints.md`, or the groups under a path prefix |
| `propose_plan({ feedback?, add? })` | `omniqa plan` as a child (groundwork, planner, reviewer), leaving a new draft for you to approve; with `feedback`, one revising round. Overwriting an approved plan is refused unless you confirm it in `omniqa chat`. With `add` (cases as `{ suite, title, type?, tier?, tags?, priority?, note? }`), `omniqa plan add` per case instead: appended to the current plan, anchored in one planner round, the approval kept |
| `review_plan_page()` | opens the plan review page in your browser and returns its url; Apply on the page writes the selection (and, with feedback, runs one planner round) while the chat goes on |
| `write_tests({ suite?, case?, priority? })` | `omniqa write` as a child, after your confirmation in `omniqa chat` (model calls, minutes); returns the writer's summary |
| `read_pending_changes()` | the changes `omniqa serve` received that nothing has synced yet |
| `read_visual()` | `.omniqa/visual-pages.yaml` and `.omniqa/visual-hooks.ts` as they are on disk |
| `try_visual({ page, project?, env?, lang?, twice? })` | one page captured as a visual run captures it, nothing kept: what a run would make of it against its baseline, and where it changed; what is still fixed over the page once the hooks ran (each layer's place, share of the screen and text, the selectors that find it alone, its buttons and links with the `page.getByRole` call or the selectors that find each alone); whether an overlay keeps it scroll-locked; each kind of video player once, with the controls over its video (shown while it is paused) by their class; with `twice`, the elements where two captures differ |
| `write_visual({ file, text })` | `.omniqa/visual-hooks.ts` (`hooks`) or `.omniqa/visual-pages.yaml` (`pages`) written whole once you answer y to the change it shows in `omniqa chat`; a pages file that does not parse is refused before the question, a hooks file that does not load after it, and the file is put back |
| `read_sync(index?)` | the report of the last sync (or the one `index` syncs before): the change set, the impact table, the knowledge rewritten, the tests healed, fixed, skipped or flagged, the model calls |
| `run_sync({ from?, to?, repo? })` | `omniqa sync` as a child after your confirmation in `omniqa chat` (model calls, minutes, the knowledge and tests change on disk, nothing persisted); `to` alone starts from the last synced commit (a deploy), else the commit the knowledge was built from; with neither, the pending webhook changes |

Under each answer: the tools that ran and the model calls. Every run writes a transcript, one JSON line per step
(decision, tool, args, result or error, timings), under `.omniqa/runs/` (a folder git ignores, which keeps its last 50 transcripts: a command that opens one more takes the oldest away; `<timestamp>-chat.jsonl`; `omniqa chat` keeps
one `chat-<timestamp>.jsonl` per session with the turns); the values of the env vars `omniqa.config.ts` names and the
account values of `product.yaml` are redacted before a line is written. `.omniqa/instructions.md` (`omniqa init` writes
a commented example and, outside it, the interview's notes) is appended to every model's system prompt: the executor,
the reviewer, the writer, the analyst and the chat agent. `omniqa test` records a summary of every run under `lastRuns` in
`.omniqa/state.json` (the last 20: time, projects, environment, files, counts, each failure's first error line, the heal
lines, the model calls) and each test's last outcome under `results` (by its file and title, once, whatever the number
of runs), and `ingest`, `crawl` and `index` record `knowledge` (last ingest, crawl and index, repos, pages,
chunks).

## Onboarding and the test plan

`omniqa init` is a scripted interview over stdin (no model call; every answer but an environment's url has a default in
brackets, so a prepared answers file can be piped in; the end of the input takes the defaults that are left, and Ctrl-C
at a question stops the command there, with nothing asked or run after it): the product name; the environments one by one (a name of letters,
digits, `.`, `_` and `-` that no other environment has: it is a key of `product.yaml` and what `--env` takes; the url where the
product is running, a local run included, asked until one is given and never an `example.com` host, the documentation's
placeholder, nor a url that carries a name and a password (`user:password@`), a query or a fragment: the url is
written to `product.yaml` and `state.json`, printed by `omniqa status` and shown to the models, and no page under it
would carry a query (a site behind an HTTP sign-in gets `httpAuth` on its environment instead, below); tier `dev` or `prod`; whether exploration is allowed; whether mutations are allowed: `n` makes the
environment read-only); repositories as local paths
or git urls (urls are cloned shallowly into `.omniqa/repos/`, gitignored) and, when one is on GitHub or GitLab, where the product
is deployed from (`1` GitHub Actions, `2` GitLab CI, `3` elsewhere: a script, a server, by hand; a number or a name, the product
repository's host by default); the tests you already have, in a repository apart from the product's (`test_repos:`, local paths
or git urls cloned the same way, an ssh url with this machine's ssh key and an https url with `TEST_REPO_TOKEN`, else the
product's token; at a terminal an https url that asks for a sign-in is offered as its ssh url where this machine's ssh key
reads that, `1` taking it and `2` keeping the https url with `TEST_REPO_TOKEN` in the To do: their titles are read, nothing
is installed or run, and the plan takes each flow they
check); documentation as local paths or urls (markdown,
HTML, text; PDFs through `pdftotext` when it is installed) besides each repository's top-level README.md and the markdown
under its `docs/`, which are read without an entry; a url is opened as it is typed, through the pinned Chrome where the
fetched page has little text, and one OmniQA cannot read is said at once and not taken (`<url> opens a sign-in page, so
OmniQA can't read it. Save the page as a PDF or markdown file in this folder and give its path instead.`; a page that shows
no text says so, and one that answers an error or does not open asks to check the url); the testing kinds, by number or name (`1` e2e,
which is always on; `2` or `api` for deterministic API tests, `scope.api`; `3` or `visual` for [visual tests](#visual-tests),
`scope.visual`, then where their pages come from: `1` every page of the product's sitemap, the default, `2` only the pages
listed in `.omniqa/visual-pages.yaml`, and where they run: `1` this machine, the default, `2` Docker ([in Docker](#in-docker)), with the note on `.omniqa/visual-hooks.ts` under the file in the listing and, at a
terminal, a To do for each project whose start page still shows a cover once the environment's cookies and `localStorage`
are set (`mobile: the start page still shows "Are you over 18? Yes · No": ask omniqa chat to close it`), and the
[schedule](#on-a-schedule)'s To do of that answer as `omniqa add visual` gives it; several as
`2 3`, all three as `all`; the answers `e2e`, `both` and `e2e and api` of earlier versions still mean what they meant; kinds
left off are turned on later with `omniqa add api` and `omniqa add visual`); the devices of the e2e tests (`1` or `desktop`, the
default: a desktop browser window; `2` or `mobile`: a phone, the iPhone 17 emulated on the pinned Chrome; `3` or `both`), and
with visual tests the devices of theirs, asked apart after their pages ([devices](#the-devices-of-a-test)); native apps, none or per platform the app id and where it runs (`devices.<platform>.runner`
local, remote or cloud); the model
provider by number, 1. Anthropic (`ANTHROPIC_API_KEY`), 2. OpenAI (`https://api.openai.com/v1`, `OPENAI_API_KEY`), 3. OpenRouter
(`https://openrouter.ai/api/v1`, `OPENROUTER_API_KEY`) or 4. another OpenAI-compatible API, whose base url and key env var name
it asks; the model and effort per role (`<model id> [effort]`, a refused effort asked again; with visual tests, their three
roles after the others, Enter writing their own models on OpenRouter); and anything else the agents
should know, one note a line (production signs in through Google only), written outside the comment of
`.omniqa/instructions.md`; a note with a link is kept, with a line that nothing opens it and that a repository goes under
`repos:` or `test_repos:` and a page under `docs:`. It asks for no account: the `plan` stage looks for them first ([test accounts](#test-accounts)),
and the accounts in answers an older OmniQA stored are written to `.omniqa/test-accounts.yaml`. Piped input that ends before a question without a default (an environment's url, another API's
url or model) stops the interview there. The answers write the files above, `repos:`, `test_repos:` and `docs:` source lists into
`product.yaml`, and `onboarding: { stage, answers, updatedAt }` into `.omniqa/state.json` (names only, no secrets).
`state.json` and `tests/plan.md` are written whole (beside the file, then moved over it), so a run stopped while it
writes leaves the earlier file; a `state.json` that is not JSON all the same (edited by hand, cut short by an older
version) stops every command with one line that names it and what to do. Then
the stages run, each under a header that says where the onboarding stands (`Stage 1/5  Plan`, `Stage 2/5  Approval`,
`Stage 3/5  Keys`, `Stage 4/5  Knowledge`, `Stage 5/5  Tests`) and a rule. What the plan stage found and made is laid out
in blocks under it: the groundwork as a table (crawl, repos, tests where `test_repos:` names any, docs, index), the test accounts, a row for each round of the
planner and the reviewer under a line that names the two models at work, and the plan as a table. A line is laid out to
the terminal's width, 100 characters at most; the few colours are off on a pipe and under `NO_COLOR`:

| Stage | Does |
|---|---|
| `plan` | groundwork without the knowledge base: a 15-page guest crawl of every environment, the dev tier first, whatever its `explore` says (kept when one exists; the first crawled environment, a dev-tier one where there is one, owns `crawl/` and each further one `crawl/<name>/`; the crawl follows links and sends no form, whatever `mutations` says; the environment's `cookies:` and `localStorage:` are the visitor's; a base page that does not load, or answers a 5xx, stops the stage before any model call, with one line naming the environment, its url and the error, and the stage stays `plan`; a product that answers and gives a guest no page, a 401 or another site to sign in on, stops nothing: the groundwork's row reads `crawl  0 pages  staging gives a guest no page: …; …`, with what would get it crawled (the knowledge build as an account that signs in, an account or `cookies:` where there is none, the url to check for a 404, the list entry to take out), and the plan is made from what else is known; where nothing else is, no repository and no documentation, the stage stops with `nothing to plan from: …` before any model call), a structural map of each repository (`omniqa ingest`; a git url of `repos:` or `test_repos:` with no clone yet is reached before the crawls, so one its server refuses stops the stage at once), the tests of each `test_repos:` repository by their titles (`.omniqa/knowledge/tests/<name>.md`, a section a test file with its groups and tests nested: describe, test and it of JavaScript, TypeScript and Ruby, a feature's scenarios, the test functions of Python, Go and PHP; a test file whose titles it cannot read is named; nothing is installed or run; a git url is cloned and pulled as a repository is, an https url with `TEST_REPO_TOKEN` where it is set, else the same token, and an ssh url with this machine's ssh key, and one that asks for a sign-in stops the stage with its ssh url to give and `TEST_REPO_TOKEN` to set), each such repository read whole once a commit ([the team's tests read whole](#the-teams-tests-read-whole)), each documentation source in full (`.omniqa/knowledge/docs/<name>/<file>.md`: the `docs:` entries, and each repository's README.md and `docs/` markdown without an entry; a url page with under 200 characters of text, or one that answers an error, is read again through the pinned Chrome, which an app's scripts draw their text in; a page that sends its visitor to sign in, a password field, an HTTP sign-in or a redirect to a sign-in route or an identity provider, or that shows no text either way, is not read, and its row says so: `docs  0 files  wiki.example.com (not read: opens a sign-in page; save it as a PDF or markdown file and list its path under docs:)`, as does a source that failed), the index; then, on a project with no account, the accounts the team's tests sign in with and the look for test accounts, a question each ([test accounts](#test-accounts)); then the planner, the `writer` role with `skills/test-plan.md` (a case is an action and the product's reaction: `A guest signs up through the Sign up button on the home page`, where the button being there is the first step; that an element, a text or a page is there is never a case of its own, and wording or looks never are, since a visual check covers them; for each feature the flow that makes it worth having for each kind of actor, the rules it enforces with the product's answer, the round trip of what it creates and what one actor's action changes for another; a first plan has at most 12 suites of 8 cases and no size to reach; each flow the team's own tests check (`tests/<name>.md`, which `read_product` names) that a test can do here is a case, past those limits where need be, and what of them no test can do here is a `leftOut` line for each reason; titles promise only what visible text, a url or a title can prove, never the console, the network or timing; what a test cannot set up itself goes into the preconditions; a case with a signed-in actor is planned only where a test can sign in: as an account of `product.yaml`, or, without one, by typing a sign-in that takes no password and whose values the knowledge states, a seeded user's phone and a fixed one-time code, on the tiers where they hold. `read_product` and the reviewer's facts say which holds in a `Sign-in:` line (the cases `omniqa sync` proposes for a change get it too); a project with no account is told once, before the planner, what it gets and what would allow more, as the `none` row of the `Test accounts` block: `No signed-in page is tested, and what changes or deletes something is done as a guest only. Add accounts to .omniqa/test-accounts.yaml any time, then run omniqa init.`) and the tools `read_product`, `search_knowledge`, `read_knowledge`, `list_routes`, `write_plan` and `add_suites` (a plan of more than 40 cases does not fit in one answer: `write_plan` takes its first suites and `add_suites` the rest; a project with `test_repos:` gives the planner 8 more calls for it), judged by the `reviewer` role with `skills/review-plan.md`, up to three rounds; exhaustion, or a reviewer verdict with `needsHuman`, marks the plan "needs a human" and says why; what the planner leaves out although the product has it or you asked for it (a signed-in page where no test can sign in, a form on a read-only environment) it says in `write_plan`'s `leftOut`, a line each with why no test can do it here and what would allow it, 8 at most: the lines are the `left out` rows of the plan's table and a block of the plan review page, and `state.json` keeps them as `plan.leftOut` (`tests/plan.md` does not carry them); a revision is shown the lines of the plan before it and says again what still holds, and a plan that leaves nothing out clears them |
| `review` | a draft exists: it goes to the reviewer first, the planner revises only on a revise verdict |
| `approval` | the plan as a table, where the stage before has not just printed it (suites, cases, the tiers that have cases, the priorities, the types once a case is not an e2e one, the statuses once a case is written, skipped or needs a human, the reviewer's verdict with the first sentence of its evidence, what the planner left out), then the answer: at a terminal (stdin a TTY, `OMNIQA_NO_OPEN` unset) the plan review page (below) opens in your browser with an Approve button, and the terminal says where it is (`› Review and approve it at http://127.0.0.1:<port>/ (opened in your browser)`, with what the buttons do under it): unchecked cases become `skipped`, feedback is one more planner round after which the page reopens with the revised plan, Cancel or 30 minutes leave the draft on disk; otherwise (piped input, `OMNIQA_NO_OPEN=1`) the question `Approve this plan? [y/N/feedback]`: `y` approves (`plan.approvedAt` in state.json), free text is one more planner round with that feedback and the question repeats, `N` or EOF leaves the draft on disk; `--approve` approves without either |
| `keys` | `omniqa doctor`, then the `.env` lines still needed (names only: model keys, account fields, git-host and device tokens); stops here until they are set; it leads to `knowledge` where there is no build yet, or the build was made before an account was added, and to `tests` otherwise |
| `knowledge` | `omniqa knowledge build` (below); `omniqa init` goes on from the keys gate into it and into `tests` when it completes; a build the budget stopped keeps the stage, and so does one that found no site to crawl (it is down, or an account does not sign in). A build stopped or failed after its walks names the command that goes on without them (`omniqa knowledge build --skip-static --skip-crawl --budget 160`); `omniqa init` run after that command finished takes its build for the stage's own (`built since by omniqa knowledge build (…); nothing is built again`, under the stage's header) and goes on into `tests` |
| `tests` | `Review the plan in your browser? [Y/n]` (the page below; `n` or EOF skips it), then `omniqa write` for the dev cases, and after a question for the prod ones, on a production environment that explores (all priorities, the default budget: 480 model calls a case, three rounds at their cap of 160); the stage moves to `done` and prints the `omniqa test dev` and `omniqa test prod` commands; a run the budget stopped keeps the stage, and so does one in which a case failed (a model that does not answer, a site that is down): it ends with `omniqa init: stage tests: N cases failed …` and exit 1, and the next `omniqa init` writes what is still planned, or leaves out what you untick on the review page; a case that needs a human is written (a `test.fixme`) and holds nothing up |
| `done` | prints the commands per tier again |

The `plan` stage needs the writer's and reviewer's key in `.env`: an interactive run names it and waits, re-reading `.env`
at each Enter; `--approve`, Ctrl-D and piped input stop there instead. A key the provider refuses (HTTP 401) stops the
stage naming the env var and the key that goes there; `omniqa init --force` asks for the provider again. `omniqa init` run again resumes at the first
unfinished stage and says so; a flag that answers the interview (`--url`, `--provider`, `--ci` and the others) is
refused there, since nothing would read it. `omniqa init --force` asks the interview again with the earlier answers as
its defaults (Enter keeps each; with such a flag, the flags' defaults as on a first init) and writes the files again: one
that was changed by hand since is kept under `.omniqa/runs/<timestamp>-init/`, and the run says so. An init stopped
while it set the project up (the answers given, its files not all written) goes on from its answers and asks
nothing. A folder that holds a project `state.json` knows nothing of is named before the first question. `omniqa plan [--feedback "<text>"] [--approve]` runs the
`plan`, `approval` and `keys` stages on any project with a `product.yaml`; on a project whose onboarding is done the
stage stays `done` (the plan's own approval says where the plan stands, and the last line names `omniqa write` for the cases the plan added)
(the QA agent's `propose_plan` calls it with stdin closed, so it leaves a draft). The transcript of each planning run lands
under `.omniqa/runs/<timestamp>-plan.jsonl`, redacted like the chat's.

`tests/plan.md` is the suite's maintenance index, written by the planner and readable by humans and `omniqa status`:

```markdown
# Test plan: Shop

- product: Shop
- date: 2026-10-17
- product commit: shop-web 9d7af12, shop-api f4d650d

## cart — Browse and add to the cart

Tiers: dev, prod

| id | title | type | priority | tiers | tags | devices | mutates | preconditions | knowledge | routes | status |
|---|---|---|---|---|---|---|---|---|---|---|---|
| cart-1 | A guest adds a widget to the cart | e2e | P0 | dev | @cart | desktop, mobile | mutating | none | crawl/home.md › Page; repos/shop-web/map.md › Routes | / | planned |
| cart-4 | A guest opens the cart from the header | e2e | P0 | prod | @cart | desktop | read-only | none | crawl/home.md › Page | / | planned |
```

One table per suite; a case has an id (`<suite>-<n>`), a title, a type (`e2e` or `api`), a priority (`P0`, `P1`, `P2`),
the one tier it runs on (`dev` or `prod`), its tag, the devices its test runs on (an e2e case: [devices](#the-devices-of-a-test);
an api case has none), `read-only` or `mutating`, preconditions (account role, data), the
knowledge sections and routes it depends on, a status and, once written, its test file. A case runs on one tier: a stage
and production are two products to test, so the dev tier is planned broadly and the prod tier with the critical journeys
alone, and a journey wanted on both is two cases with their own ids (two cases of a suite may carry one title on
different tiers). A case's tag is its group (`@cart`, `@auth`): the planner gives every case one, the area of the product
it belongs to most, the same tag for the same area in every suite, kind and tier, and a tag is `@` and lowercase
letters, digits and dashes. A row of an earlier OmniQA's plan, or one a hand edited, may carry several (`@cart @auth`):
it loads and runs as before, and the first is its group. The statuses: `planned`; `written` (the writer wrote and the reviewer
approved its test, `file` names it); `skipped` (unchecked on the plan review page: the writer
writes it only when `--case` names it, a re-plan never reintroduces it, `checkPlan` ignores it; or accepted in `tests/accepted-cases.yaml`, [Test writer](#test-writer)); `needs-human` (the reviewer never approved it: its test is a `test.fixme`
with the last feedback as a comment; or the writer ended without a test, and the row names no file). A re-plan keeps the id, the title as it was spelled, the status and the file of every
case whose title and tier match a case of the previous plan (one of its own suite first, then of any other), its devices, and the tags of one that has its test, gives a case that
plan did not have its suite's next free number, never one a case keeps or a test on disk carries (`omniqa plan add` and a
sync's proposals number the same way), and re-appends a skipped case the planner dropped; the planner's prompt lists
the skipped titles as excluded. A case without a test whose row carried several tags has one after a re-plan, the first,
so it stays in its group.
Edit it by hand freely: the parser matches columns by their header names, ignores bold and backticks, gives a row without
an id its suite's next free number and skips sections without a table. `write_plan` validates a plan before it is written: every case carries one tag, a mutating case cannot run on a
production tier whose environments are read-only, `api` cases need `scope.api`, every case names a knowledge section (an
existing file under `.omniqa/knowledge`) or a route, and tiers must exist among the environments. Its optional `leftOut`,
what the plan leaves out, is no part of the file: `state.json` keeps it (`plan.leftOut`), absent where there is none.

## Plan review page

`omniqa plan review` renders `tests/plan.md` as one self-contained page (inline CSS and script, no external asset, dark
like the scheme page), serves it from a `node:http` server bound to 127.0.0.1 on a free port (or
`--port`), opens it with the platform opener (`open`, `xdg-open`, `start`) and prints the url for a headless terminal. The
header shows the product, the plan date and the product and knowledge commits. A summary follows: the cases selected, per
tier and per priority (live, as boxes are ticked), in a project with two devices or more the selected e2e cases of each
device, and per status (how many are planned, written, need a human or are skipped); then the reviewer's last verdict from `state.json` in a block of its own, its text open while the plan needs a
human and folded once it is approved; under it, where the planner left something out, a `Left out` block with its numbered lines
(`plan.leftOut`), each saying what would allow it. On the page a plan is approved on, after a round with feedback (yours at
the approval or `omniqa plan --feedback`, or `omniqa add`'s own), a `Last round` block follows: the cases the round added, each
a link that opens its tier, its kind and its group and brings its row into view, and the titles of the cases it dropped
(`plan.round` in `state.json`, gone once the plan is approved). An added case's row carries a `new` mark, its group stands
open, and the cards of its tier and its kind and the line of its group say how many they hold (`3 new`); where the new cases
stand under one kind the page opens there by itself. Then the plan's tags, in the order the plan first names them, each with the
number of selected cases it groups and, on the served page, as a field with a pencil: a name typed there is the tag's on every case at
once, a name that is no tag (`@` and lowercase letters, digits and dashes) is marked and not kept, Escape drops what was
typed, and two tags given one name count as one group, the field of the one that took the name dimmed. A plan without tags
has no such block. The cases follow where their tests stand, as the folders do, a level at a time, so a plan of a hundred
cases fits a screen: a card per tier (`dev`, `prod`) with its cases, how many of them are selected and its kinds; a click
on it opens, under it, a card per kind (`e2e`, `api`) with the tags that head its groups; a click on that opens the
kind's groups, each a panel that is shut until its line is clicked. An open card is marked in a pale purple, and what it
opened stands in a box of that colour whose top edge points up at it. Where there
is one choice it is open by itself: the one tier of a project, a tier's one kind, a kind's one group. The address keeps
the place (`#dev/e2e`), for a reload and the browser's back. A group is the cases that carry the same tag first: the tag
heads the panel, beside the titles of the suites its cases come from, and a rename in the row of tags reaches it, and the
cards, at once; cases without a tag (a plan from before the tags) are a group of their suite. A tier,
a kind and a group each say how many of their cases are selected.
A group's line has a checkbox that toggles its cases, opened or not, and unfolds a table of them whose columns line up from panel to panel: the checkbox,
the id, the title with, under it, the tags the case carries besides its group's and the preconditions, then the
priority, read-only or mutating and the status as labels; a case that changes data on production is flagged
in red. In a project with two devices or more (the projects of `omniqa.config.ts`), an e2e case has a `Runs on` line under
its title, with the name of each device as a toggle and no box to tick: the name is lit in the accent's colour while the
case runs on that device and hollow with a dashed edge while it does not, and a click on it, or the Space key, switches
it ([the devices of a test](#the-devices-of-a-test)). A group's line has the same names for its cases, lit where all of
them run on the device and dashed in that colour where some do: a click puts the device on every checked case of the
group, and the next one takes it off the cases that keep another device, so a group's toggle drops no case. A case whose last device
is taken off is unchecked, checked again it runs on every device, and the toggles of an unchecked case rest. An API case
has no device. Below, a feedback box; the Apply and Cancel buttons sit in a bar that stays at the bottom of the window, with the
count of the selection and what a click will do: the cases skipped, the tags renamed, the cases whose devices changed (with feedback typed at the approval stage the button reads Send feedback).
Under 900 pixels a case stacks into a block: its id, its title, its labels; a group's devices stand on a line of their own in its header.
`tests/plan.md` is yours to edit ("Edit by hand freely", its own intro says): a rewrite, by `omniqa plan`, `omniqa write`,
`omniqa plan add` or Apply, renders the plan and keeps what a hand added besides it: lines above the suites, a suite's
lines outside its table (they move below the table), a column of your own (a new case's cell is empty) and a section
that is no suite (it moves below the suites). A file with Windows line ends reads the same.
Apply posts the selection: the CLI writes the unchecked cases as `skipped` (a re-checked skipped case is `planned` again)
into the plan as it is at that moment, so what `omniqa write` or `omniqa plan add` changed while the page was open stays
(a case the page did not show is left as it is, one the plan no longer has is not brought back),
gives a tag renamed on the page its new name on every case that carries it and in the test of a case that has one, where
a run reads it (two tags given one name become one; `Plan review: renamed @auth to @login on 4 cases`),
sets the devices of each case whose toggles were changed, in its row and as the marks of its test where it has one
(`Plan review: the devices of 2 cases changed`),
runs one planner and reviewer round when the feedback is non-empty (the plan is revised in place: the onboarding stage and
your approval are kept), prints the new summary and stops (a round that fails at the approval question, typed there or
sent from the page, leaves the plan as it was and prints the feedback back as `omniqa plan --feedback '<text>'`, the
command that tries it again); Cancel or the timeout (`--timeout <minutes>`, default 30) leave
the plan untouched; Apply and Cancel close the tab (a tab with history, such as one the url was pasted into, a script may
not close: there the page shows a done message instead). `--static` writes `tests/plan.html` for a read-only look.
The server answers its own page alone, as the coverage page's does: a request under another name than `127.0.0.1` or
`localhost`, one that carries another site's `Origin`, and a POST whose body is not declared `application/json` are refused,
so a script of another website open in the same browser can neither read the plan nor apply a selection.
The `approval` stage of `omniqa init` and `omniqa plan` opens the same page with an Approve button and a Reviewer line (the
verdict, the rounds, the model calls and the whole evidence) when a person is at the terminal; the `tests` stage asks
`Review the plan in your browser? [Y/n]` for a second look after the knowledge build; the QA agent opens the page on request
(`review_plan_page`), as does the MCP tool `omniqa_plan_review`, applying the selection in the background.

## Coverage tree

`omniqa coverage` answers "what is covered" at any time. The test files are the truth of what exists: every `test()` and
`test.fixme()` in `tests/**/*.e2e.ts` and `*.api.ts` with its title, the plan id the title starts with, its tags,
its file and line and the steps its recording holds, hand-written tests included (a test without a plan row is of the
tier whose folder it sits in, `tests/dev` or `tests/prod`, and of none outside both: it runs on every environment); the plan adds the feature (the suite),
the tier, priority, type, status and anchors; `results` in `state.json` adds how the test itself last ended (passed,
failed or skipped, when and on which environment), and a result `tests/coverage.md` itself shows for a test stays where
it is of a later day than the state's, or the state has none: the file is also written by runs this checkout's state
never saw (a CI job, each group's with its own tests' results). A test a run left out (a pattern, a word, another tier's folder), cut short
(`--max-calls`) or never loaded has no outcome from that run, so it is not passed because another test of its file
ran: it keeps what it did when it last ran, or says `never ran`; a skip never replaces a pass or a failure. (For a test
no run has an outcome for yet, a run recorded by an earlier build still answers by its file: failed when it names the
test among its failures, skipped for a fixme, else passed.) The tree is Product → scheme part →
feature → test file → test: a feature groups under the part every route its cases cite belongs to (a part's or a
connection's crawl-page citations, the pages of a connection's endpoints; exact matches only), otherwise it stays flat; a
hand-written test without a plan row sits under its file's feature as `unplanned`; a plan case without a test keeps its
plan status; a test on disk whose row still says `planned` is a draft the writer left. One line per test:
`✓ home-1: A guest sees the home page … · written · P0 · dev, prod · 5 steps · last: passed 2026-10-22`. A written
e2e test that does not read as a user flow (a `page.goto` after its first step, a url checked by a pattern instead of a
path, a `do` recorded as a navigation to an address) ends its line with `not a user flow` and is listed under "Not user
flows" with why and the `omniqa write --case` command that rewrites it; `omniqa status`'s coverage line ends with their ids.
The line of a case that needs a human ends with why: `… · last: skipped 2026-10-22 · why: the cart line is not named`, cut
at a word past 160 characters (`--json` has it whole). That is what the `// needs a human: …` comment directly above its
`test.fixme` says: the test file is committed, so a laptop and a CI job write the same `tests/coverage.md`. A case whose
writer left no test and a fixme written by hand without that comment have no such end.
Below the tree, what no case cites: scheme parts (a frontend no feature's routes belong to, a backend no api case requests, a data
store or third party nothing reaches directly), crawled routes (with the page title; "cited only by skipped …" when only
a skipped case named it) and the endpoints of `api/endpoints.md` no api case requests (by the `METHOD /path` in a case
title or a test's `api.get(…)`); then the counts per status, tier, priority and last result. `--md` writes
`tests/coverage.md` (nested bullets, tables for the uncovered items and the counts), also written at the end of the plan
stage (`omniqa plan`), `omniqa plan add`, the plan review page's Apply, `omniqa knowledge build` and `knowledge review`,
`omniqa write` and `omniqa sync` (each also refreshes the [project README](#project-readme)); `--json` prints the model;
`--tier` and `--feature` narrow it; `omniqa status` prints the counts line; the QA agent reads it through
`read_coverage` and MCP through `omniqa_coverage`.

At a terminal `omniqa coverage` opens the page and says that `--tree` prints the tree there instead; `--page` asks for
the page wherever the command runs. It serves the same tree as a page on 127.0.0.1 (the page code and the look the plan review page shares: inline CSS
and script, no external asset, dark), opened with the platform opener: a summary (the cases written, a toggle per status
that shows or hides its rows, the counts per tier, priority and last run, how much is uncovered), then the tests where
they stand, a level at a time as on the plan review page: a card per tier with what its tests are (after `prod`, one for
the tests of files outside both tier folders, which run on every environment), which opens a card per kind, which opens
the kind's groups, each a panel that folds, shut until clicked: the tag its tests carry first with the features they come
from, or their feature where they carry no tag. In a panel each test file heads its tests, each a row with its status and priority as labels, the tags it carries
besides its group's, its line in the file, its recorded steps and its last run; a case that needs a human says why under
its title, the whole reason however long. Then the uncovered list. A group of e2e
or api tests has an Add test line that unfolds a form (title, priority, a note): the case joins the group's suite on the
tier and with the kind and the tag of where the form stands. Apply appends
the case to `tests/plan.md` as `planned` with the suite's next id, the note as its precondition and `knowledge:
user-added`, runs one planner round (the `writer` role with the test-plan skill and the read tools plus `anchor_cases`)
that fills its knowledge sections and routes the way the suite's other cases cite theirs (a case the planner cannot
anchor keeps `user-added`, and the writer reads the suite's other cases' anchors instead), rewrites `tests/coverage.md`
and prints the `omniqa write --case <id>` command in the terminal and on the page; Ctrl-C or `--timeout <minutes>`
(default 30) end the page. `omniqa plan add "<suite-slug>: <title>" [--type e2e|api] [--tier dev|prod]
[--tag @name]... [--priority P0|P1|P2] [--note "…"]` does the same from the terminal (a new slug creates the suite; a
dev case is marked mutating, a prod case read-only; `--tier` names the one tier, and without `--tag` the case takes the
tag every case of its suite carries; with more than one `--tag` it carries them all, and the first is its group), the QA agent's `propose_plan({ add })` from a
conversation, and `omniqa write --case a,b` writes the additions like any other planned case.

## Project README

`omniqa init` writes `README.md` next to the config: a page about the product under test, not about OmniQA. Its title
and intro are written once and are yours; the rest is a block between `<!-- omniqa:begin … -->` and
`<!-- omniqa:end -->` that OmniQA renders without a model call from the project's files:

| Section | From |
|---|---|
| What `<name>` is | the Overview of `.omniqa/knowledge/scheme.md` without its `(source: …)` citations; under it `_Draft: …_` while the scheme is a draft or no review is recorded, or `_The reviewer did not approve …_` when it needs a human |
| Environments | `environments` in `.omniqa/product.yaml` read as written, never an account or a `$VAR` value: name, url (trimmed, with any `user:password@` removed from its authority and the query and fragment dropped, since a share link carries a token), tier, and the notes `read-only` and `replay only` |
| How the parts connect | a picture OmniQA draws without a model call, `.omniqa/knowledge/scheme.svg`, embedded as an image that scales with the page: the parts as cards in three columns (frontend; backend; datastore, third party and any other kind as groups of the last), an arrow per connection with its head at the part called (one arrow with two heads for a pair of connections, none to a part the scheme does not list), dark unless the system prefers light; under it one line per part with its kind and the first sentence of its responsibilities. The same scheme, interactive, is `.omniqa/knowledge/scheme.html`, written with the picture and opened by `omniqa scheme`. The coverage is not in the README (a big product would make it long): `tests/coverage.md` and `omniqa coverage` have it |
| Working here | the commands and files of the project, linked from the config's `testDir`; while no test is on disk, the first line says that `omniqa write` writes the planned cases |

Until the scheme exists, the Overview and the parts say "Filled in by `omniqa knowledge build`.".

The block is refreshed wherever `tests/coverage.md` is written. `omniqa write`, `omniqa sync`, `omniqa plan add` and
`omniqa coverage --md` print it on their coverage line (`wrote tests/coverage.md (21 plan cases, 9 tests on disk) and
README.md` when README.md was written, with the problem named after the counts when it could not be refreshed); the plan
stage, the plan review page's Apply, `omniqa knowledge build`, `omniqa knowledge review` and `omniqa test` after its run
refresh it silently. The picture and the scheme page are written with the block, whenever the scheme has parts. `omniqa test`
in CI, `omniqa write --persist` and `omniqa sync` commit README.md, the picture and the page with their other changes only
while the README holds the block, as it is on disk, your notes outside the block included; with `testDir: "."` sync commits the whole
project folder anyway. A project created before README.md existed gets it on its first refresh.

`omniqa init` creates README.md. When it creates the project and a README of yours already exists, it appends the block
after your text. Otherwise a README without the markers is yours: OmniQA never writes it, `omniqa init --force`
included, and `write` and `sync` leave it out of their commits (except a sync with `testDir: "."`, see above). That is
how to opt out: deleting README.md does not, since the next refresh creates it again, while a README without the
markers does, an empty one included. To opt an existing README in, or back in, put these two lines where the block
should go, each on a line of its own; the next refresh fills them:

```text
<!-- omniqa:begin -->
<!-- omniqa:end -->
```

The begin line may carry any text after `omniqa:begin`. A README with a begin line but no end line, or one that is not
UTF-8, is left as it is. Only a file named exactly `README.md` is managed: a README in another case (`readme.md`) or
under another name (`README.rst`) is yours and is left alone; rename it to `README.md` to have the block there. While a
`readme.md` is in the folder, OmniQA neither writes a `README.md` nor adds one to its commits (the pair would collide on
a case-insensitive checkout); a `README.rst` does not stop it from writing its own `README.md`.

Init lists README.md among the files it wrote: as created, as appended to ("your text kept; …"), or with its block
refreshed (a README with the markers, on `--force`); it lists nothing when the block is current or the README is yours,
and prints a "left as is" line for a begin line without an end line.

## Test writer

`omniqa write` turns the plan's cases into tests (`omniqa write --selected` takes the ones ticked on a pull request a sync
opened: [Proposed tests](#proposed-tests)), in this order: by priority, dev cases before
prod ones, then plan order; a skipped case only when `--case` names it; `--suite`, `--case`, `--priority`, `--tier`, `--type` narrow
it and `--dry-run` lists it. For each case the `writer` role runs on the agent kernel with `skills/write-tests.md` and the
tools `read_case`, `read_scheme`, `read_endpoints(prefix?)`, `read_knowledge(path)` (the crawl page of each route the case
names, `api/auth.md`, `crawl/forms.md`, `xref.md`), `search_knowledge`, `list_tests` and `read_test` (reuse helpers, never a
duplicate), `open_session(path?, account?)`, `login(account, wrongPassword?)` and `sign_up` (a sign-in and a sign-up after a step: [a visitor's sign-in](#a-visitors-sign-in)), `do`, `assert(claim, timeout?)`, `snapshot`, `close`, with `steps(name)` where the project has [steps files](#steps-files) and `admin(action, args?)` and `login_again(refused?)` where it has [admin actions](#admin-actions) (the MCP authoring session with exploration
on, opened at the test's starting page, so the writer walks the flow once through the same executor the test will use: on
its own tier: a dev case on the dev tier, a prod case on a production-tier environment whose `explore` is on, `--env` naming either;
where production says `explore: false` a prod case is not written, and the command names the line to take out) and `write_test(steps)`. Every agentic test reads as a user flow: one `goto` opens the starting
page and every later page is reached the way a user reaches it, with a `do` that clicks its link or button. A written case is one `test()` in `tests/<tier>/e2e/<suite>.e2e.ts` (the folder of its tier, `dev` or `prod`, and of its kind; one file per suite and tier, created or appended, the
same case's block replaced; a block under the case's id that carries another title is another case's test, so the case
fails before any model call, the line says which test to rename or remove, and the block stays) titled `<id>: <title>` with the tags of its row and a mark for each of its devices (`{ tag: ["@cart", "*desktop"] }`, and no option where the row has neither; a tag is a
group of tests and says neither a kind nor a tier: those are the file's suffix and its folder; a mark says which projects the test runs on, [the devices of a test](#the-devices-of-a-test); a test that is written again keeps
the tags and the marks its file has, so one a hand added or renamed there stays), built
from `agent.do` and `agent.assert` steps, `expect` on the url and the title, the `logIn` fixture for a precondition that names a
`product.yaml` account (the writer's task and the reviewer's facts list the accounts; an actor `product.yaml` lacks signs in
as the case states it, typed as `do` steps when no password is involved: a seeded user's phone and one-time code)
(a `wrongPassword` step signs in with a wrong one through `logIn(account, { password, expect: "failure" })`, which returns the
error the page shows; for an account that signs in with a one-time code it types a wrong code of the code's shape; a `signUp` step creates a throwaway account through the `signUp` fixture from the sign-up spec
`write_signup` puts into `tests/<tier>/api/_auth.ts`, where mutations are on; an `admin` step runs an action of `.omniqa/admin.ts` on that account, and a `loginAgain` or `loginRefused` step signs it in again: [admin actions](#admin-actions)), no selectors and no sleeps (an assert on a result the product makes carries the `timeout` the session's assert was given: [an assert that waits](#what-the-executor-sees)); the session's recording is carried into `tests/__recordings__/<tier>/e2e/<suite>.json` for the steps the
test repeats verbatim, so the first run replays them for free. A walk's steps stay recorded where the writer opened a session again after it, to try
a step once more or to write the test in: a step of the test is taken from the last session that walked it in the same words, a session's steps in
the order it walked them and whatever the step's place in the test (a test leaves out a step its walk made, an assert tried in other words first,
or has one more, which only a later session walked), and `close` says which earlier ones are kept. `write_test` checks the file parses (as Bun reads TypeScript, never running it), refuses
a title that already exists in another test file, a second `goto`, a `do` the session walked as a navigation to an address
(the session's `do` says so as soon as it has walked one, before the rest of the flow is walked) and an `expectUrl` that is not a path or a path prefix (`/` renders as `toHaveURL((url) => url.pathname === "/")`), a step
that quotes an account value or an env value the config names (the evidence the session, the first run and heals record has
them as `[redacted]`, a gap the replay skips; `write_api_test` refuses them in a path or a body), and refuses a prod case while a step would log
in, type or click a button (the recorded actions decide; a step without a recording has to be walked in a session first)
unless the production environment allows mutations. Then the first run: `omniqa test --grep "<id>: "` on the same
environment with exploration on, on the session's device and then on each other web device of the case's row, up to the
first that fails ([the devices of a test](#the-devices-of-a-test)), recording what the session did not and, on another device,
that device's own actions where the session's do not fit (on production each explored step prints its
`omniqa: explored on production` line, kept with the run in `omniqa status`, and the case persists through a pull request); its result goes to the `reviewer` role with
`skills/review-tests.md` (intent matches the case, assertions are meaningful, steps are observable actions and repeat, tier safety,
preconditions honoured, the run passed) and the recorded steps, another device's own beside the walked ones; a red run is
a revise verdict without a model call. Under the first run's line the reviewer is shown the steps that run could not repeat as the session had
recorded them minutes before, on the session's device: a `do` whose recorded actions no longer fitted the page and was planned again, with what its
replay missed (`healed step 3 ("click the newest order") …: replay missed action 1: no link reads "Order 1042"`), and an `assert`
whose recorded evidence was not found and was verified again, with the evidence as it was and as it is (`re-verified step 9 (…): evidence "Saved 3m ago" -> "Saved just now"`).
A later run seldom repeats such a step either: each asks a model there. So the reviewer asks for a wording that repeats (a place alone where the list
grows, a claim that names only the words that stay), where it saw only `passed, 4 model calls` before; a step whose words already say only what
holds on every run is no reason to revise. A device
whose runs never replay (`replay: false`, a group in `noReplay`) plans every step on every run, and nothing is listed for it. The skill names what a test
can say (the e2e step kinds; for an API test the status, the content type, the top-level keys, the cookies and, on an error
answer, `values`) and every revise must fit it; a case whose title promises more (no console errors, network timing, the
body of a successful HTML answer) gets a revise verdict with `needsHuman`, which ends the rounds at once. `withReview` runs
up to three rounds, each revise round letting the writer edit the test (the feedback and the previous test in its prompt)
and rerun, and the reviewer of a new test is told from the second round on what the rounds before sent back, none of which it asks for again; a revise verdict names every step that must change in its one answer, a fault that holds for several steps for each of them; exhaustion, or a `needsHuman` verdict (every reviewer of the loop may answer it), marks the case `needs-human`
in the plan and wraps the test in `test.fixme` with the reviewer's last feedback as a comment. A later round that ends
without a test (the writer wrote none, or the round reached its cap) keeps the last draft the reviewer judged the same way,
its comment saying why the rounds ended and what the reviewer asked (the file and its recording as that draft's first run left
them; `omniqa write --case <id>` writes the case again). A case whose writer ends before any review (it wrote no test, or its
round reached the cap) leaves no draft and is `needs-human` too, its row without a file: the writer has answered that the case
cannot be written as it stands, so `omniqa write` takes it up again only when `--case` names it, after the case or the product
changed (a written case named again by `--case` keeps its test and its row when its writer ends without one: it failed). A step of the
session that the product does not take (a `do`, an `assert`, a mail or an admin step, a sign-in, a session that does not open)
does not end the writer's run: the writer reads why it failed, and after a `do` what the step did on the page before it failed
and where that left the page, and goes on; nothing of a failed step is recorded. A writer that then ends without a test has the
last such step beside its own words in the reason (`…; its last failed step: …`). A writer that says it is done while its
session is still open and no test is written is told so, once, and goes on with its walk: a model had ended a case in the
middle of a walk with a request for its next turn. One that says so again has given the case up, as one that had closed
its session. A round in which no session opened is no
answer about the case, as a product that is not running leaves it: the case failed and stays planned
(`the writer opened no session and wrote no test; the last: …`). So it does where two calls in a row that the writer got wrong
(a `write_test` that was refused, arguments a tool does not take) end its run, and the reason quotes the last of them
(`the writer stopped after two failed calls in a row and wrote no test; the last: …`). After a round the reviewer judged, either
end keeps that draft, as above. Each written case updates
`tests/plan.md` (`status`, `file`) and `tests` in `state.json` (written, needs-human,
model calls, time; every draft's first run is counted per case, so `omniqa status` shows the first-run success rate under
`Writer:` and `--json` carries `tests.firstRunRate`). One model call budget covers the writer's decisions, the session's executor
and verifier, the first runs and the reviewer: `--budget N`, by default the worst case: 480 calls for every selected case (three rounds, each at its cap), so a run is not
stopped by its budget unless you pass a lower one (a written
case costs about 35 calls, a round that writes nothing up to 60, a round of a ten-step flow whose first run plans every step
again, as an agentic one does, about 130); the `write:` line prints it before the first call. In one round of a case the writer and its session may
spend 160 calls at most, and the next round counts from none again. The first runs and the reviewer's call come after them and
are counted in the run's budget and not in this cap: a draft whose first run passed is always judged. A first run may make the
calls the budget has left and no more: at the call past them it ends, and the run stops as it does in a round. A round that reaches the
cap ends the case, `needs-human` with the last draft the reviewer judged, or, before any review, with none
(`needs a human: round 1 reached its cap of 160 model calls (no test, …)`), and the run goes on to the next case. When the budget is reached the run stops cleanly with the summary of what was
written (exit 1) and the next run picks up the remaining cases: the case it stopped in keeps its plan row `planned`,
and `state.json` notes the stop (`tests.lastStop`). A draft of it the reviewer had judged by then stays for that run to go on from, a `test.fixme` under the stop and the reviewer's
feedback, with its recording (`shop-9: the draft the reviewer judged stays in tests/dev/e2e/shop.e2e.ts as a test.fixme under its feedback, with its recording (the budget stopped the case in round 2)`;
a row that said `needs-human` names that draft, and `omniqa status` its reason). A draft no review had judged is taken back, its block and recording restored to what they
were, and so is the judged draft of a written case named again by `--case`: that case keeps the test that was approved. The
summary's model calls are said by who asked (`writer`, `sessions`, `first runs`, `reviewer`), those of the case the run stopped in too. A
provider answering HTTP 402 (no credit left) stops the run the same way at the first occurrence, naming the provider. So
does a provider that cannot be reached: a model call whose connection fails is tried three times (2 s and 4 s apart, as
after a 429), and when the third fails the run stops with the reason (`could not be reached in 3 tries (…)`); no case is
marked failed for it.
A case with a tag is written with the approved tests of its group before the writer: every other e2e case of the plan
with that tag that is `written` and whose test stands in its file as a `test` (no `test.fixme`), each by its file and
title with its steps as the file has them (whole tests in the plan's order while they fit in 6000 characters, the first
always; the rest are named without their steps, and `read_test` shows their files). The writer words a step that does what one of theirs does
as they word it, letter for letter, and walks it so: two tests of one flow that were worded apart had each recorded the
flow's steps its own way, and one passed where the other did not. The reviewer of the new test is shown the same tests.
It sends no `do` back for the words an approved test says it in, names the steps worded otherwise only with a revise it
answers for another reason, and judges what the test proves by this test alone. A case without a tag is shown none, and
neither is an API case. A wording approved once is so the pattern of the tests after it: a step worth other words gets
them in the approved test first.
Every case's last outcome stays in `state.json` (`tests.cases`: written with its file, needs a human with the reviewer's
feedback or the writer's reason, failed with the reason: its test file holds another case's test under its id, or an error
that says nothing of the case, and its row stays `planned`); `omniqa status` lists the ones that failed or need a human under `Writer:`, which is what
`omniqa chat` reads to explain them, and the run's summary says so when there are any. A run in which a case failed exits 1,
after what it wrote is kept and, with `--persist`, committed; a case that needs a human is no failure of the run.
A case that needs a human is finished by one: its draft's `test.fixme` made a `test`, its steps put right. The
`omniqa test` run on that person's machine in which the test passes, on every device it ran on, marks the case written:
its row in `tests/plan.md` says `written` with the file the test is in now, `state.json` keeps that as the case's last
outcome, so `omniqa status` lists it no more, and the run's summary says so (`Written  shop-7: its test is no test.fixme
any more and passed, so the plan says written (it said needs-human)`). The plan is theirs to commit with the test. A run
in CI marks nothing: its checkout goes with the job, and what such a run commits is recordings and the coverage.
Where `omniqa init` stopped in its tests stage (a case failed there, or the budget stopped it, and its line names
`omniqa write` for the rest), a run that leaves no planned case, with nothing failed and nothing stopped, finishes the
setup as init's own stage would and says so (`setup: finished (…)`): `omniqa add` takes a finished
setup only, and `state.json` is where it reads it (`onboarding.stage`).
A case you take as it is (what its test would report is how the product is meant to work) is accepted in
`tests/accepted-cases.yaml`, a file of its own beside `plan.md`: the case's id and the reason, one line a case
(`access-2: The two accounts share one workspace, and both read it by design.`). `omniqa write` then leaves it out: no
test is written and nothing is asked of the product or of a model, a draft, an earlier test or a `test.fixme` of it
goes, its row in the plan is `skipped`, and the run says `access-2: accepted as it is (tests/accepted-cases.yaml: …): no test is written`.
Without its line the case is written again by the next `omniqa write --case <id>`.
`--persist` commits the written files, their recordings, `tests/plan.md` and `README.md` (while it holds the block) on
the branch under test (a pull request on a protected branch), on by default in CI. The transcript of every run lands
under `.omniqa/runs/<timestamp>-write.jsonl`, redacted like the chat's.

## API tests

An `api` case of the plan becomes a deterministic test in `tests/<tier>/api/<suite>.api.ts` on the `api` fixture:
`omniqa/test` exports it (a request client on the environment's url, Bun's `fetch` with a cookie jar, or, where `api: { mode: page }` holds,
the production tier's default, the test page's own request context after it opened the url) and `accountFields(name)` (a
`product.yaml` account's fields from the environment). `write_api_test(method, path, actor, body?, status?, values?)` makes the
request now, as a guest or as an account signed in through `tests/<tier>/api/_auth.ts`, and writes a test asserting the status
(default: the one `api/endpoints.md` lists for that actor), the content type and the top-level JSON keys it observed. A
redirect is the answer and is not followed: the test makes the request with `maxRedirects: 0` (an option of the fixture's
calls; default 20) and asserts the redirect's own status and the path of its `Location`
(`expect(response.headers()["location"]).toMatch(/\/login/)`), which is how a guest sent to the login page is proven turned
away; where `api: { mode: page }` holds redirects are followed, since a page's fetch hides them, and a test that passes
`maxRedirects: 0` fails there saying so. No
response body is ever stored, only key names, status codes and, for an error answer, the text of the one or two top-level
fields `values` names (`expect((await response.json())["error"]).toContain(…)`: the whole observed text or a part the writer
picks; a text carrying an account value, an id or a token is refused), which the reviewer requires when the case's title names
an error. A case that spans requests (log in, then read the profile; log out, then be refused) passes the earlier ones as
`before`: they are made first on the same request context, in order, and written as plain steps, each asserting its observed
status and the cookies it set or cleared (`expect((await api.post("/login", { data: { "email": fields["email"], … } })).status()).toBe(200);`),
so the main request carries their session; one that answers 4xx or 5xx is refused. A mutating request (POST, PUT, PATCH, DELETE) is written
only for a case the plan marks mutating, on an environment that allows mutations, and never for a case on the read-only
production tier. `tests/<tier>/api/_auth.ts` is generated once per tier by `write_auth` (a stage and production may sign in differently) from `api/auth.md` and `crawl/forms.md`
(the login endpoint and method, how the fields travel, which request field carries which account field, the session
cookie, and `before`: the same-origin cookie-setting calls `api/auth.md` shows between the login page load and the login,
made first on the same context so a two-step login works), tried with the case's account before it is written, and reviewed with the first case that needed it; its first
line carries the spec (`// omniqa login: {…}`) so the CLI reads it back; `write_signup` adds the sign-up spec (`// omniqa signup: {…}`)
and `apiSignUp(api, overrides?)`, which signs a throwaway account up with generated credentials and returns the response
unjudged (a request on that endpoint renders through it; `account` and `fields` send an existing account's email for the
already-registered case). The `signUp` fixture and `apiSignUp` refuse an environment whose mutations are off, on either tier. Every
account they create with generated credentials is deleted after the test, passed or failed, through the sign-up spec's
`teardown` (a self-deletion endpoint, `DELETE …/users/{id}` with the account's own session and its password as the
confirmation, the id read from the sign-up answer), which `write_signup` derives from `api/endpoints.md` or the code's routes in `xref.md` and keeps only when its
trial account deleted itself through it; the writer's trial and session accounts go the same way. The trial sign-up goes
through a page whatever the environment's `api.mode`, as the `signUp` fixture and a session make theirs: a product that
takes a sign-up from its own pages alone (it checks the `Origin`) answers it. A deletion the product
refuses is a warning line in the report, never a failure; without a teardown the report says the account was left;
`tearDown(api)` from `omniqa/test` deletes the accounts a request context of your own signed up. The first run and the reviewer round apply as for
e2e cases; API tests never call a model. `omniqa test prod` on a read-only environment runs the
prod folder's API tests, which the writer wrote as GET cases there.

## Visual tests

`omniqa test visual` (`omniqa test dev visual`, `--env`, `--project` as for the other kinds) captures every page of
`.omniqa/visual-pages.yaml` on the projects its `devices:` names (each web project of `omniqa.config.ts` where the file has
no such line) and compares it with that page's baseline. The baselines
and the runs stay on the machine that takes them, in `.omniqa/visual/<environment>/<project>/`, which git ignores:
`baseline/<page>.png`, and a folder a run under `runs/`, named by its start time (`2026-12-05T09-30-00-000Z`), with
`results.json`, `report.html` and, for each page that failed, `<page>.png` (the capture Accept takes), `<page>.new.jpg` (the
capture with what the judge reported boxed red and every other change dashed amber) and `<page>.baseline.jpg` (the
baseline as it was compared), each at most 1,280 px wide and 3,000,000 px. A page's file name is its url without the
scheme, the host and the trailing slash, `/` written `-` (`/help/returns/` is `help-returns`); the start page keeps its host
(`shop.example.com`). A run older than a week is
deleted, and so is an older run's capture of a page a later run captured again. With no kind, file or tag named, `omniqa
test` runs the visual tests after the others where `scope.visual` is on (`omniqa add visual` sets it); named alone,
`visual` is the run. An Android project, a native app's project and a Firefox project are left out, a line each.

Under each project's heading, a line at the bottom of a terminal counts its pages as they are checked and names the last
one (`desktop: 37 of 158 pages checked · /products`; none in a log). A failed or skipped page is printed above it as it
ends, its reason under it; a new or passed page is only counted. The project closes with one line, `158 pages checked in 4 min 2 s: 150 passed · 6 failed · 2
skipped`, and the run with the summary of every project. A page ends as one of four, as the report and `results.json`
name it:

- `NEW` (`+`) `Baseline Created`: the page's first capture, kept as its baseline.
- `PASS` (`✓`) `Exact Pixel Match`: within the pixel gates: under 0.1% of its pixels changed (pixelmatch at a threshold of
  0.1, the two captures the same size), and no cluster of changed pixels of 300 CSS px or more, counted in 16 px cells at
  the device's scale. A page outside them goes to the judge (below), and passes with its reason where the judge finds the
  change routine (cards reshuffled by a rotation, content pushed down by a taller banner).
- `FAIL` (`✘`) the judge's reason: `The 'Add to cart' button is missing from the first product card. Also: The price under
  it turned red.` A run with a failed page exits 1.
- `SKIP` (`-`) `Capture Error: …`: no capture to compare: a page an overlay keeps scroll-locked (`page scroll-locked by an
  overlay (document 600px vs content 3000px) -- fullPage would be viewport-only`), a viewport that did not take (`viewport
  393@3x never established (tried: 980@3x)`: a phone lays a page without `<meta name="viewport">` out 980 px wide), a
  browser without H.264 on a page with videos, a capture whose rows from 16,384 px down repeat the page's top, a page that
  would not stay at its top for the shot, a hook that called `skip`, a page that did not load, a baseline that is no PNG
  (the line names the file to delete). `AI API Error: No verdict model answered: …`: no model of the judge's list answered,
  each one's error named. A skip does not fail the run; a run in which no page could be captured or judged does.

The judge is the `visual` model ([model roles](#model-roles)): it is shown both captures, a close-up of each changed region
and their list, numbered, with what the pixels prove (content pushed down by a given height, a page bottom that did not
change), and answers PASS or FAIL with what changed, the region it is in and the other changes it saw. A FAIL is then checked
before it stands: a claim against what the pixels prove is refused; an element said to be added or removed is looked for in
the other capture, where the claim puts it and then across the whole page, by the `visualProber` model, with the
`visualConfirmer` model asked where the prober saw it or could not answer. A claim refused is put once more, with the
reason, to the judge's first model where that model gave it; refused again, the page fails with `Visual change detected
in 2 region(s) — see highlighted region(s). The AI's description of it failed automated verification and was discarded
(verification trail below).` Each further change
the judge named in another region joins the reason as `Also: …` once a probe sees it where it should be and not in the other
capture, five at most. In the picture the regions of what the reason names are boxed solid red and every other change dashed
amber; the report says under the reason what changed in each amber region (`Possible noise:`) and what else changed inside a
large red one (`Other changes:`), both from the `visualProber` model, with the model that answered, its reasoning and the
trail of each check. A page's calls cost what OpenRouter bills for them, `aiCost` in `results.json`, summed in the report.

Each page is captured in a context of its own, with the project's device and viewport and the environment's `cookies`,
`localStorage` and `httpAuth`, as an e2e test's context has them, three pages at a time, in the pinned Chrome with its GPU
compositing off. The page loads (45 s at most), its viewport is checked, Google's sign-in prompt (One Tap) is hidden for
good (Google draws it in the page for Safari, which a phone device's user agent names), the hooks' `afterLoad` runs, the
page is scrolled down so what loads on view loads and back to its top at once (no smooth scrolling), its lazy images load,
`beforeShot` runs; an overlay that keeps the page scroll-locked is closed (its close button, else Escape); with each click
of `dismiss` and of the overlay's close, and after each hook, the pointer is taken off the page through its bottom, since
what lies under a click would be drawn hovered (and one that leaves through the top opens exit-intent popups); small fixed
widgets stay where they sit, a phone's bottom bar moves below the footer, videos rest on their first frame, looping
animations on one pose, and live values on fixed placeholders (a time of day as `00:00:00`, a date from yesterday on, and
the text of the elements `mask` names, as `•••` in their own font); the whole page is then taken from its top with its
scripts paused, so what is fixed to the screen is drawn on the first screen. It is still pictured as a visitor with scripts
sees it: Chrome counts a paused page as a browser without scripts, so the page's styles for one (`@media (scripting: none)`)
are kept from applying.

`.omniqa/visual-pages.yaml`, which `omniqa init` (the third kind) or `omniqa add visual` writes:

```yaml
sitemap: true        # every page of /sitemap.xml
translations: [/]    # and the language versions the sitemap names for these pages (hreflang)
pages: []            # pages the sitemap misses; a language version as { path: /de/, lang: de }
devices: [desktop]   # the projects of omniqa.config.ts the pages are captured on
exclude: []          # paths left out: a page whose path starts with one of them
mask: []             # CSS selectors of live values (a counter, a countdown) drawn as ••• in their own font
schedule: {}         # when omniqa serve runs the visual tests: each project's times of day, as desktop: [10:30]
timezone: Europe/Berlin # the clock of those times, on whichever machine runs them
```

`devices:` is the answer to `Devices of the visual tests` (`1` desktop, `2` mobile, `3` both), which `omniqa init` and
`omniqa add visual` ask after the pages: every page is captured on each device named, and no page is marked for one of
them. A run that names no project takes these; `--project` takes the one it names, whatever the line says. A name
`omniqa.config.ts` does not have stops the run with a line that says which, an empty list is refused when the file is
read, and without the line every web project is taken. The visual tests' devices are their own: a phone the pages are
captured on runs no e2e test until a case is given it.

`sitemap: false` takes the listed pages alone. Paths are on the environment's url; a full url is taken as it is. The
sitemap is read through the browser, so it follows the machine's proxy, and as its XML where it names a stylesheet; a
sitemap that cannot be read, or lists no page,
stops the run, its line saying that `sitemap: false` captures the listed pages instead; a sitemap index is followed one
level, a compressed one is not read; the pages come in the sitemap's order, then the language versions, then the listed pages, one page a url.

`.omniqa/visual-hooks.ts` is the product's own code for what cookies and `localStorage` cannot close (an age gate, a consent
dialog, a guide that opens late). `omniqa chat` writes it when asked ("close the age gate on mobile"): it captures the page
as a run does (`try_visual`), reads what is still fixed over it with the selectors that find each layer and button, writes
the code once you answer y to the change it shows (`write_visual`), and captures the page again to tell what closed; asked
for live values, it captures a page twice and puts the selectors of what changed on its own under `mask:`. The file:

```ts
import type { VisualHooks } from "omniqa/test";

export default {
  // Once the page loaded at the project's width.
  async afterLoad(page, ctx) {
    await ctx.dismiss("#age-gate button.confirm");
    await ctx.dismiss(page.getByRole("button", { name: "Accept all" }));
  },
  // After the scroll pass, before the shot.
  async beforeShot(page, ctx) {
    if ((await page.locator(".onboarding").count()) > 0) await ctx.dismiss(".onboarding .skip");
  },
} satisfies VisualHooks;
```

`ctx` holds `project`, `url`, `lang` (a language version's), `dismiss(target, appearMs = 2500)` (waits that long for the
element, with `0` not at all, then clicks it up to six times until it is hidden) and `skip(reason)` (the page ends as a
Skip with that reason). In `beforeShot` the page has settled: `dismiss(target, 0)` clicks what is there without holding a
page that has none of it.
`dismiss` takes a CSS selector (`:visible` too) or a locator such as `page.getByRole("button", { name: "Accept all" })`
for an element known by its text; `:has-text`, `text=` and `>>` are not CSS, and a selector the driver cannot read ends the
page as a Skip that says so. A hook that throws ends the page as a Skip naming it (`Capture Error: visual-hooks.ts
beforeShot: …`); a file whose default export is not that object stops the run.

Each run's `report.html` is one page a project: the failed, skipped, passed and new pages in four columns with their
reasons, a chip a language where the run has language versions, a filter, Compare (both pictures side by side, zoomed
together) and Accept on each failed page, Accept selected over the checked ones. `omniqa visual report` serves
`.omniqa/visual/` on 127.0.0.1 and opens the latest report of each project (`--env`, `--project` repeatable, `--port`);
Accept there writes the run's capture over the page's baseline, and a row a baseline newer than the report shows as
accepted. Accept is refused, the row saying why, for a page a later run captured again (`The page was re-captured by a later
run, AFTER this report was generated — …`), a run older than a week (`No current capture for <page> — runs are kept 7 days.
…`), a capture that is no PNG and a page that did not fail; a report opened from its file cannot accept. The report carries a
token of the server's own process, which an Accept must bring, and the server answers at 127.0.0.1 only.

### On a schedule

`omniqa serve` runs the visual tests at the times `schedule:` gives each project (`desktop: [10:30]`, `mobile: [09:00, 15:00,
20:00]`; one time may stand without its list), as `omniqa test visual --project <name>` runs them, on the same environment.
The times are on the clock of `timezone:`, a zone of the time zone database that `omniqa init` and `omniqa add visual` write
from the machine they run on, whichever machine runs serve: serve takes that zone as its process's, and the browser of
every visual run takes it, whether serve, `omniqa test visual` or `try_visual` starts the run, so a page that shows the time is
captured the same on any machine; a file without one keeps the clock of the machine. Serve's first line names the zone (`visual tests at
10:30 (desktop) on staging, Europe/Berlin time; reports on http://127.0.0.1:8788/`); a zone Intl does not know stops it.
One run goes at a time: a time that comes during another run waits for it, and
a time the machine slept through is skipped, a line saying so. A project the config does not have, or one the visual tests
leave out, stops `omniqa serve` before it starts. The runs' reports are served as `omniqa visual report` serves them, on
127.0.0.1:8788 (`--report-port`), for as long as serve runs. After each run one message goes to the webhook `notify.webhookEnv`
names (`SLACK_WEBHOOK_URL`): `:eyes:  New Visual AI Test (DESKTOP)  :eyes:`, the Total, Passed, Failed and Skipped counts
and a View Full Report button to the run's report, in Slack's blocks with a `text` line for notifications. A run that could
not happen sends `Visual AI Test (DESKTOP) did not run: <why>`; a run started by hand sends nothing; without the variable
serve says so as it starts and runs anyway. Ctrl-C stops a run that goes on: it keeps no report and sends nothing.

The reports open elsewhere behind a password: `OMNIQA_REPORT_URL`, the https address where a tunnel or a proxy of yours
serves them, and `OMNIQA_REPORT_PASSWORD`, 16 characters or more (`openssl rand -base64 18` makes one), which the browser
then asks for under any user name. The buttons take that address, the reports bind `--host`, and the name they are reached
by is not checked. An address that is not https, or has no password, stops serve as it starts. `--report-host` binds the
reports on another address, with a password or without: `0.0.0.0` in a container, whose port is published on the
machine's 127.0.0.1, where they still answer a page asked as 127.0.0.1 or localhost alone.

### In Docker

`omniqa init` and `omniqa add visual` ask where the visual tests run, after the pages: `1` this machine (`omniqa serve`) or
`2` Docker, on this machine or another; the answer is kept with init's answers (`visual.docker`) and picks the steps of the
To do. `omniqa init` writes `.omniqa/serve/compose.yaml` whatever the answer, and `omniqa add visual` writes it for `2`
where an older init wrote none:

```yaml
name: omniqa-shop                     # a compose project a product, named after it
services:
  omniqa:
    image: ghcr.io/iaros-iaros/omniqa:<version>   # the OmniQA that wrote the file
    init: true
    restart: unless-stopped
    volumes:
      - ../..:/app                    # the project's folder, mounted
    ports:
      - 127.0.0.1:8788:8788           # the reports, on that machine alone
      - 8787:8787                     # the change webhooks, where the project has a changelog
```

`docker compose -f .omniqa/serve/compose.yaml up -d` in the project's folder starts it; it starts again with Docker. The
image, which each release builds from the repository's `Dockerfile` and pushes as
`ghcr.io/iaros-iaros/omniqa:<version>` and `:latest`, is Ubuntu 26.04 with the release's download for Linux (OmniQA and its Bun), the pinned Chrome for
Testing and the libraries it needs (`omniqa install --with-deps`), git, and the Noto fonts (with CJK and color emoji) and
Liberation, its text smoothed in grey (Ubuntu's smoothing for an LCD screen's sub-pixels, which colours the edges of letters in
a capture, is off); its command is `omniqa serve --report-host 0.0.0.0`. The folder is mounted, not copied: a `git pull` reaches the
next run, `.env` is read from it as on the machine, and the baselines stay in `.omniqa/visual/`. OmniQA runs as the owner
of the folder (`root` where Docker Desktop shows every mounted file as root's; another user has `/tmp` as its home); it resolves the
config's `import "omniqa"` from the image, so a `node_modules/omniqa` link of the machine that shares the folder is left as
it is. The image is built for Intel and AMD (`linux/amd64`) and ARM (`linux/arm64`) processors, and Docker takes the machine's.

## Knowledge base

`omniqa knowledge build` fills `.omniqa/knowledge` from the sources `product.yaml` names and the running dev
environment, in six passes, one line of output each:

| Pass | Writes | What it does |
|---|---|---|
| static | `repos/<name>/map.md` | `omniqa ingest`'s map (stack, layout, components) plus a dissection of the code without a model: page routes (react-router objects and JSX, Vue and Angular route objects, Next, Nuxt and SvelteKit page files, path strings in route files), API handlers with their method, full path (league/route and Laravel group prefixes resolved, Symfony, NestJS, Flask, FastAPI, Django, Rails, Go, Spring, Next api and app routes; client and fetch calls marked), the controller and the models its code mentions, models and tables (Prisma, TypeORM, Doctrine, Eloquent, Django, Rails, Go, GraphQL, SQL, Phinx, Laravel, Rails, Django and Knex migrations), auth (middleware and guards, auth calls, auth endpoints, auth-named files), feature flags, integrations and data stores (dependencies, directories, compose services), env var names (never values; `.env` itself is never opened), pipelines (GitHub Actions, GitLab CI, Dockerfiles, compose, Helm) and test suites; every fact carries its `path:line`. A 20 000-file repository is listed once and only the files the heuristics select are read, with caps per section (`STATIC_CAPS`); the `Dissection` section says what was skipped. The `analyst` role then writes the map's overview (one model call per rewritten map) |
| docs | `docs/<source>/<file>.md` | the `docs:` entries of `product.yaml`, and without an entry each repository's top-level README.md and the markdown under its `docs/` (into `docs/<repo>/`; a file a `docs:` entry names or contains is read once, under that entry; the block OmniQA writes into a project README is dropped): markdown, HTML (scripts, styles and chrome stripped), plain text, urls (the page and its same-origin links one level deep, 20 pages at most; a page with little text is read through the pinned Chrome, and one that sends its visitor to sign in or shows no text is not read: `docs: <name> not read: opens a sign-in page; save it as a PDF or markdown file and list its path under docs:`) and PDFs through `pdftotext` when it is installed; chunked by heading for the index; incremental by content hash (a page read through Chrome, by its text) |
| crawl | `crawl/*.md` (the first account the environment has), `crawl/guest/*.md`, `crawl/<account>/*.md`, `api/endpoints.md`, `api/auth.md`, `crawl/scripts.md`, `crawl/navigation.md`, `crawl/forms.md` | the crawler of `omniqa crawl` with `product.yaml`'s `crawl` settings, once as a guest and once per account, recording every request in memory (HAR-shaped: method, url with ids replaced, status, content type, size, whether it carried a cookie or an authorization header, the page that made it; no bodies, no header values): the endpoints grouped by path prefix with the calling pages and the statuses per actor, the login flow (the requests between the login form submit and the first authenticated page, the cookie names that appeared, the pages guests were redirected away from), the first-party scripts with their declared source maps and, when a map is exposed, its original file names (never their content), the page graph and every form with the request its submit produced where the crawl submitted one (the login form, and no other). A page file also holds what the page's frames of another site show (a payment provider's card field): their elements among the page's, and their forms in a `Frames` section, by the frame's origin. The crawl reads there and does nothing else: no form of such a frame is sent, no button pressed, no link followed. Each page file gains a `Requests` section. A production-tier environment is crawled when it is named with `--env` or when there is no dev-tier environment, whatever its `explore` says: no model acts in a crawl, and it sends no form but the login form, whatever `mutations` says |
| xref | `xref.md` | runtime endpoints matched to code handlers by method and path, crawled pages to declared routes and components, forms to the endpoints their submits hit, models to the endpoints whose handlers mention them; `exact` (equal once ids and placeholders are normalized), `pattern` (a declared placeholder took a concrete segment; a form linked by its action), `guess` (only the tail of the paths agrees: a proxy prefix, a relative client path); the unmatched endpoints, handlers and pages as their own lists |
| scheme | `scheme.md`, `review.md` | the knowledge creator, the `analyst` role with `skills/knowledge.md` and the tools `read_product`, `list_knowledge`, `read_knowledge`, `search_knowledge`, `read_xref`, `read_endpoints` and `write_scheme`, writes the overview, the parts (frontend areas, backend services, data stores, third parties), how they connect (which pages call which endpoints, which handlers touch which models, where auth sits), the entry points per actor, the data entities and the limitations; `write_scheme` refuses a statement without a citation (the overview's sources go at its end as `(source: …)`, like every statement's in `scheme.md`), a citation to a file, section or `path:line` that does not exist, an endpoint that is not in `api/endpoints.md`, a part no connection names, or empty limitations, and the model fixes them. The knowledge reviewer, the `reviewer` role with `skills/review-knowledge.md`, judges structure, citations and consistency with `xref.md` and `api/endpoints.md`; up to three rounds; exhaustion marks the scheme "needs a human" |
| index | `.omniqa/index.sqlite` | the FTS5 index over every knowledge file |

Every file the build writes carries `<!-- knowledge: <commit> <time> -->` after its title, where the commit is the
repositories' commits joined (`shop-api f4d650d, shop-web 9d7af12`), so a stale section is visible;
`state.json`'s `knowledge` section records the commit, when it was built, the scheme state, the model calls and the
section counts, `omniqa status` prints them, and `omniqa plan` writes the commit into the plan header
(`- knowledge commit:`). Memories under `knowledge/memory/` are left alone. The whole build runs behind one model
call budget (`--budget`, default 80, review rounds included): when it is reached the build stops with
`stopped: model call budget of N reached (used N); raise it with --budget`, keeps what the finished passes wrote (a
`scheme.md` the analyst already rewrote is recorded as a draft) and exits 1. A build stopped after its walks (the
budget is mostly spent by the scheme's rounds, which come last) names the command that goes on:
`go on with omniqa knowledge build --skip-static --skip-crawl --budget 160: what this build made stays,
so no page is opened again` (twice the budget it had). Run again as it was, the build would walk
the product again. A build that fails after its walks (the analyst wrote no scheme in its 24 steps, a model's key)
names the same command, without a budget. The transcript of every build lands under
`.omniqa/runs/<timestamp>-knowledge.jsonl`, redacted like the chat's.

**Is there a site to crawl?** The build asks before it rewrites or pays for anything: as a guest and as each account it
signs in and opens the first page the walk would, and writes nothing. It stops there, with one line and exit 1: the
crawl, the request files, the cross-reference and the scheme on disk stay as they were, no model is asked, and
`omniqa init` stays at the knowledge stage. What stops it, in this order:

- **The product fails**: no answer, or a 5xx, for any actor (`environment staging at <url> did not load (is the product
  running there?): …`, with `for <actor>` when the others were answered). A file written without the one actor who met
  it would read as if that actor never asked.
- **An account that has a password, or a one-time code, does not sign in** (`could not sign in as free on staging (…)`). A walk as a guest
  in such an account's place would be written into the account's folder and remove every page only the account saw, so
  that walk is never made, by the build, by `omniqa crawl` or by a sync.
- **An account signs in and is given no page** (`… gave free no page to crawl: its start page answered HTTP 403`).
- **No visitor is let in at all** (`… gives no visitor a page to crawl: …`): every walk is a guest's, and the start
  page answers a 4xx, sends the visitor to another site, or is one `crawl.exclude` or the deny list keeps the crawl
  from. The line says what would let it in: an account that signs in or the environment's `cookies:`, the url to
  check (a 404), the entry to take out.

A guest the product keeps out (a 401 for a product that signs its members in) stops nothing, nor does an account with
nothing to type, which walks as a guest: those walks are not made, the members' are, and the crawl's line says so
(`crawl staging as free: …; not walked as guest (its start page answered HTTP 401)`). The same is asked again after the
crawl itself, should the site have gone meanwhile. `--skip-crawl` builds from the crawl on disk.

What the dissection does not see: code outside the repositories you named, routes built from constants or closures
the regexes do not follow (nested league/route and Laravel closure groups are noted as skipped), files past the caps,
binaries and bundles (no decompilation; the repositories are the source), pages the crawl never reaches (menus that
render on click need `crawl.seeds`), requests a user action would trigger (the crawl follows links and submits the login form, and no other), and whatever a guest and the accounts cannot reach. The scheme's `Limitations` section and `xref.md`'s unmatched lists say
so per build. Two functions are ported from morluto/rea (MIT) to read exposed source maps (`NOTICE`,
`DEPENDENCIES.md`); the rest of rea's ideas that shaped this (evidence per finding, limitations stated, no header
values or bodies retained, observed and inferred facts kept apart) are re-implemented here with no code copied;
`DEPENDENCIES.md` names them.

## Environments and tiers

`.omniqa/product.yaml` names the environments a run can target:

```yaml
environments:
  staging:
    url: https://staging.example.com
    tier: dev             # first runs, heals and generated tests land here
    explore: true         # true: the model plans a step without a recording and heals a stale one; false: replay only
    replay: { desktop: true, mobile: true }     # each device's own (a project of omniqa.config.ts by its name): true: replay the recordings, model calls only for a step without one or one that misses; false: every run plans each step and verifies each assert through the models
    noReplay: ["@paywall"]                      # the groups of tests (by their first tag) the models walk on every run, on every device, whatever replay says
    deny: [/billing]      # url and text patterns the agent must never act on
    cookies: [{ name: hideNewsModal, value: "1" }]       # set on every browser context before its first page
    localStorage: [{ key: hidePromo, value: "1" }]      # likewise; values may be $VAR references
  production:
    url: https://example.com
    tier: prod            # same powers as dev behind its deny list; persistence through pull requests only
    explore: true         # the default on both tiers; false makes it replay-only (--allow-explore production overrides that for one run, logged)
    replay: { desktop: false, mobile: true }    # agentic runs on the desktop here; the phone replays
    mutations: false      # true: the agent may also fill, select, press and click; false: read-only
    deny: [/checkout, "Delete account"]
```

The comments `omniqa init` writes on `tier` and these switches say what each value means, whatever the value; the models read
`product.yaml` without the comment of a line that sets `tier`, `explore`, `mutations`, `replay` or `noReplay`, so a comment left from an
earlier value cannot mislead them.

| Key | Default | Effect |
|---|---|---|
| `url` | required | where the product runs. It may hold `{branch}` (`https://{branch}.preview.example.com`), filled from `OMNIQA_BRANCH` for the run: a preview deployment per branch. A url with a placeholder and no value for it stops the command (`environment url needs a value for {branch}`) |
| `tier` | `dev` | `prod` (`production`, as it was written before, is read as `prod`): heals and generated tests reach git as pull requests, never as commits on the branch; otherwise the same powers as `dev`, under the same switches. The tier is also the folder of an environment's tests: `omniqa test prod` runs `tests/prod` (and the files outside both tier folders) on the first production-tier environment, `omniqa test dev` runs `tests/dev` on the dev tier. The writer walks and first-runs a prod case on a production-tier environment whose `explore` is on, a dev case on the dev tier; the plan's groundwork crawls every one, and the knowledge build one when it is named or there is no dev tier; the sync runs the impacted prod cases there |
| `explore` | `true` | may a model act there: first runs and heals allowed, on both tiers; `false` makes the environment replay-only (a recorded step replays, a step without a recording fails, and no test is written or fixed there). It has no say in a crawl, which is code that follows links: a replay-only environment is crawled like any other. `omniqa init` does not ask for it and writes the line only where it is `false`. A run that names no environment takes the first exploring dev-tier one, so production is reached when it is named |
| `replay` | `true` | a device's name with `true` or `false` each, a device being a project of `omniqa.config.ts` by its name (`{ desktop: false, mobile: true }`); `true` for a device the line does not name, and one `true` or `false` in place of the mapping is every device's. `true`: cached runs, recorded steps replay with zero model calls and the model is asked only for a step without a recording or one that misses; `false`: agentic runs, every step planned and every assert verified through the models on every run, the recordings kept as the reference (below). `omniqa init` writes the line with the devices of the e2e tests and each native app's project, `true` each. An environment with `explore: false` replays on every device, and a `false` there is a config error: nothing could run. `omniqa test --replay` / `--no-replay` switches one run, on every device it takes |
| `noReplay` | `[]` | the groups of tests that never replay on this environment, whatever `replay` says of the device: a list of tags, each in quotes (`["@paywall", "@chat-quality"]`: YAML takes no bare `@`). A test's group is its first tag; a tag it carries second does not count. The models walk these tests on every run, so their asserts may claim what a result that is new each time holds: a chat's reply, a generated picture ([agentic runs and cached runs](#agentic-runs-and-cached-runs)). With `explore: false` a tag here is a config error, as a `false` in `replay` is. `omniqa init` does not ask for it. `omniqa test --replay` / `--no-replay` switches one run, these groups included |
| `deny` | `[]` | substrings of urls, element names and recorded action texts the executor refuses, before any model call; a text is matched as written and as a server reads it (`/%61dmin` and `/admin;x=1` are `/admin`), a `navigate` as the browser opens it, and a press of Enter in a form's field by the words of the form's button and the form's address, as a click on that button would be |
| `mutations` | `true` | `false` makes the environment read-only: the agent may `navigate`, `scroll`, `wait`, `search` and click links; `fill`, `select`, `check`, `press`, `upload` and clicks on anything but a link are refused before they are performed, recorded or not, and the executor prompt says so. The `api` fixture sends there what reads (`GET`, `HEAD`, `OPTIONS`) and the sign-in of the project's own `tests/<tier>/api/_auth.ts`, and refuses any other request before it leaves |
| `httpAuth` | none | `{ username, password }`: the environment sits behind HTTP authentication (the sign-in prompt of a staging server). The password is a `$VAR` reference, never the value: `product.yaml` is tracked and the models read it. Every browser context opened for the environment (the tests, the authoring session, the crawl, a sync) answers the site's challenge with it, on the environment's own origin alone: another host's challenge is cancelled, and a password the site does not take leaves the 401 itself. The `api` fixture's own client sends it with every request to that origin that names no `Authorization` of its own. Without the setting no challenge is answered: Chrome fails the page's navigation (`net::ERR_INVALID_AUTH_CREDENTIALS`) and Firefox shows the 401. On Chrome a context that answers pauses every request and lets it go, one round trip a request, so only such an environment pays for it |
| `ownCertificate` | `false` | `true`: the site's certificate is its own (self-signed, or of an authority this machine does not know) and is taken, by the browser contexts of this environment alone. Everywhere else a certificate nobody vouches for is refused, on production too. Such an environment's `api.mode` is `page` (the fixture's own client has no word for such a certificate; `request` there is refused when the file is read) |
| `cookies` | `[]` | `{ name, value, domain?, path? }` cookies set on every browser context before its first navigation (the test fixtures, the authoring session, the crawler): a switch of the product, or what turns off a modal that only shows now and then (news, a promo), so no step meets it. A notice every visitor answers (cookies, an age to confirm) is not set here: it is a step of the test ([a visitor's sign-in](#a-visitors-sign-in)). `domain` defaults to the url's host, `path` to `/`; a value may be a `$VAR` reference |
| `localStorage` | `[]` | `{ key, value }` items set on every page of the environment's origin before it loads, the same way: a dismissed news or promo modal. A click an overlay covers is refused and planned again; a step that runs out of its budget fails with a hint that says what a step answers and what these two turn off ([what the executor sees](#what-the-executor-sees)) |
| `api.mode` | `page` on the production tier, else `request` | how the `api` fixture and the writer's own requests reach the environment: `request` is OmniQA's request client (Bun's `fetch` with a cookie jar, no browser); `page` opens the url in the test's page once and issues the requests through that page's context, sharing its cookies and user agent, so a host behind bot management (one that stalls plain clients) answers; a page's fetch follows every redirect, so a test that asserts one (`maxRedirects: 0`) needs `request`. The `signUp` fixture, a session's sign-up and the trial sign-up of `write_signup` go through a page in either mode |

The `crawl:` block of `product.yaml` is for the walks: `omniqa crawl` and the knowledge build (a sync's re-crawl of the
impacted pages takes `exclude` and `login_path` from it):

| Key | Default | Effect |
|---|---|---|
| `max_pages` | `50` | the pages a walk visits at most |
| `max_depth` | `3` | how many links deep it goes from the start page |
| `exclude` | `[]` | path substrings never followed, on top of the built-in ones: `/logout`, `/sign-out`, `/signout`, `/delete`, `/remove`, `/payment`, `/pay/`, `/checkout`, `/billing`, `/purchase`, `/unsubscribe`, `/api/` |
| `seeds` | `[]` | paths opened right after the start page: pages no link leads to (a menu that renders on click) |
| `login_path` | `/login` | where the login form lives |
| `signed_in` | none | what a signed-in visitor alone sees: a page (`/account`: a guest is sent elsewhere or refused) or a text (`"Sign out"`). Where it is named, a sign-in that does not show it is none: the crawl, the knowledge build and a sync do not walk as that account, and a test's `logIn` fails. A page is asked for by the page itself and nothing is opened, so a test goes on where the sign-in left it. Without it a sign-in is done when its password field is gone (without a password: when the page no longer asks for the code), which a product that sends a wrong password back to its start page also shows |
| `account` | the first account | who `omniqa crawl` logs in as (`--account` names another; an account the environment does not have is passed over for the next); the knowledge build walks as a guest and as each account the environment has |

### Where tests live, and what a run takes

A test's folder says its tier and its kind, and its tags say nothing of either:

```
tests/
  plan.md  coverage.md
  dev/
    e2e/cart.e2e.ts
    api/orders.api.ts
    api/_auth.ts
  prod/
    e2e/landing.e2e.ts
  steps/cart.ts
  __recordings__/dev/e2e/cart.json
  __recordings__/dev/steps/cart.json
```

`omniqa write` puts a case's test in `tests/<tier>/<kind>/<suite>.<suffix>`: `e2e` or `api`, with the suffix
`.e2e.ts` or `.api.ts` (a file's kind is its suffix). A recording follows its test under
`tests/__recordings__`, and the sign-in helpers of the API tests are one file a tier (`tests/dev/api/_auth.ts`), since
a stage and production may sign in differently.

A run is on one environment and takes the tests of that environment's tier: its folder, and the spec files outside
both tier folders, which are yours and run everywhere. The other tier's folder is not walked, and a path that names
something in it is refused with the command that runs it. The environment is `--env`; else the first one of the tier
word (`omniqa test prod`); else, where every file named sits in one tier's folder, the first one of that tier
(`omniqa test tests/prod/e2e/landing.e2e.ts` runs on production); else the first dev-tier environment that explores.

A tag is a group of tests with a name: `test("cart-1: …", { tag: ["@cart"] }, …)`, or on a `test.describe`. The
planner gives every case one tag, the same one for the same area of the product in every suite, kind and tier, and
`omniqa test @cart` runs the group; several tags, like several kinds, mean any of them. A test is written with the tags
of its plan row and keeps the ones its file has when it is written again. A tag is renamed on the
[plan review page](#plan-review-page), in the plan and in the tests already written, or by hand in both.

A test's group is its tag, so for the tests OmniQA writes `omniqa test @cart` and `omniqa test --group @cart` run the
same ones. A test written by hand, or from the row of an earlier OmniQA's plan, may carry several: its group is the first,
the one the plan's page and the coverage's page show it under (a `test.describe` block's tags come before the test's own,
and a device's mark is no tag), while a tag word takes every test that carries the tag. A test with no tag is in the group
`untagged`. So a test is in one group, and the groups' runs together are the suite's, each test once. `omniqa test --groups` lists the groups of
the run's tests (the tier, the kinds and the files narrow it as they narrow a run) with how many tests each has, and runs
nothing:

```
@auth      12 tests
@cart       7 tests
untagged    2 tests
```

A test file that does not load is in no group, so the list fails and names it.

The jobs `omniqa init` writes run the e2e tests a group a job ([install guide §5.4](install.md#54-ci)), and in CI the list
goes where the host starts those jobs from. In GitHub Actions it is also a line of the step's outputs,
`groups=[{"name":"@auth","slug":"auth"},{"name":"untagged","slug":"untagged"}]`, which the `e2e` job's matrix reads; in a
GitLab job it is also the pipeline of the groups' jobs, `test-results/omniqa-<tier>-e2e-groups.yml`, which the tier's
`e2e` job starts: a job for each group, each the hidden job `.e2e` of `.omniqa/ci/<tier>-e2e.yml` with its group in
`OMNIQA_GROUP`. A run without a test lists `untagged` alone there, since neither host starts jobs from an empty list. The
`slug` is the group's name in file names: the tag without its `@`, and for a first tag of another shape (one written by
hand: `Smoke test`) its words and a hash of it, `smoke-test-340128dd`, so no two groups share one; on GitLab such a
group's job is named `group smoke-test-340128dd`, a job's name being a key of the pipeline's file.

A run of one group that persists (in CI by default) commits what a run of every group does, the recordings it changed
with the refreshed coverage, under a title that names the group (`test: heal 2 steps of @auth`). The jobs of a pipeline
push side by side: in CI a push the branch refuses because it moved meanwhile is made again on the branch's new head, with
the files this commit changed. A recording file both changed keeps the tests of both; what the run wrote from the tests
(`tests/coverage.md`, the README block, its picture, the scheme page) is written again from the branch's files, where the
coverage keeps the results the other job wrote into it; any other file both changed stops the run with git's error.

Where the branch under test takes no push (a protected branch, the prod tier, a scheduled run), the groups' jobs of one
run share one pull request, and not one each, whose coverage files would not merge. Its branch is
`omniqa/heals-<tier>-e2e-<run>`, the run being the pipeline's number on GitLab and the run's on GitHub Actions, and its
title `test: heals of the <tier> e2e tests`. The first job that healed opens it; each other puts its commit on that branch
the same way, on top of the ones there, and adds its rows to the table of the description. A run of one group outside CI
opens a pull request of its own, as a run of every group does.

The description of a pull request that carries heals says what was healed and why, and no more: a headline, what merging
does, and a table with a row for each healed step, which names the test (on the first of its rows), the step by its number
and its words in the test, and the reviewer's reason, cut at a word past 160 characters. Where the run was one group's the
table names the group, in CI as a link to its job, and a step names its device where the heals are on more than one. The
action as it was and as it is, and the lines of the replay, are in the request's changed files and in the commit's message,
which keeps the run's own lines.

#### A step recorded anew

A reviewer that cannot say whether the product changed ends the test on `needs human review at step 15 (…)`. The person
who looks and finds that the step did what its words say, so that only its recording is old, answers with one command,
which the failure prints under the test:

```bash
omniqa test prod/e2e/shop.e2e.ts --env prod --project mobile --grep ' shop-2: ' --rerecord 15
```

That run plans step 15 from its words alone, as on the test's first run (nothing of the old recording is tried or shown
to the executor), and what the step did is its recording: `re-recorded  step 15 on mobile after 3 model calls
(--rerecord: no reviewer was asked)`, with the recorded actions and the new ones under it. No reviewer is asked, and the
environment's `explore` is not needed: naming the step is the judgement. An assert so named is verified as on the first
run, and its evidence takes the old one's place. Every other step runs as on any run, so one that no longer fits after
it fails or heals as ever. Several steps are `--rerecord 15,17`, and a step of a [steps function](#steps-files) is
named with its function, `--rerecord addToCart:2`.

The flag is one test's: a run that takes more than one file, or more than one test of its file, is refused before
anything runs (the step of every test it took would be recorded unjudged), which is why the printed command names the
file, the device and the test. Without `--project` the step is recorded anew on every device the test runs on. A number
the test has no step for records nothing, and the run says so under the test. Where the product is what changed, the
test's words are what to change, by hand or by `omniqa sync`.

#### Steps files

Steps that several tests share are written once, as a function in a file of `tests/steps/`, and each test calls it by
its name:

```ts
// tests/steps/cart.ts
export async function addToCart({ agent }) {
  await agent.do('click "Add to cart"');
  await agent.assert("the cart shows one item");
}
```

```ts
test("cart-2: A guest pays for a widget", { tag: ["@cart"] }, async ({ page, agent }) => {
  await page.goto("/");
  await agent.steps.addToCart();
  await agent.do("go to the checkout");
});
```

Nothing is imported and nothing is passed: `agent.steps` has every function the files of `tests/steps/` export, by its
name, and a function is handed what a test is handed, by the names its first argument takes (`{ agent }`,
`{ agent, mail }`). What a call is given comes after that, `agent.steps.generateImages(4)` for
`export async function generateImages({ agent }, count)`, and what the function returns is what the call returns. A
name is one function's: two files that each export it stop every test and name both files, since the call would be
either, and a name no file exports fails its test with the names there are. A steps function calls no other steps
function.

A function's steps are recorded once, under its name, in the recording of its file: `tests/steps/cart.ts` in
`tests/__recordings__/dev/steps/cart.json` on a dev environment and in `tests/__recordings__/prod/steps/cart.json` on
production, each device with its own layer as in a test's recording. The test's recording keeps the call as one step at
its place. So the first test that calls a function plans its steps, and every other test and every later run replays
them; a heal of one of them is the heal of every test that calls the function, and two tests of one flow cannot come to
do its steps differently. That is also the limit: a function is for steps that are done the same way wherever it is
called. Called with other values its steps read otherwise, and each wording is recorded once beside the others.

A run names a function's step by its number in the function, `healed step 2 of addToCart ("the cart shows one item")`,
`recording stale at step 1 of addToCart (…)`, and the call counts as one step of its test: the step after
`agent.steps.addToCart()` above is the test's step 2. The [report of a failed run](#the-report-of-a-failed-run) has a
function's steps in the test's list, each with its number in the function and the function's name beside its words,
and a heal's row in a pull request reads `2 of addToCart`. The command a failure prints for a step to
[record anew](#a-step-recorded-anew) names it so, `--rerecord addToCart:2`, and says that the recording is every
test's that calls the function.

`omniqa write` calls a steps function where a case's flow goes through all of its steps, in their order: the writer is
shown the project's functions, each by its file and name with the lines of its body, its session runs one in a single
call (`steps`), and the test it writes has the call as one step. The session runs the function in the function's own
recording, as a test does: where it is recorded its steps are replayed with no model asked, and where it is not the
session's run is what records it. The reviewer of the test is shown the functions it calls and what each has recorded,
and judges a call by the steps it does, never by their words, which are other tests' too. The writer calls a function
that is handed the agent alone and takes no values; one that is handed more (`{ agent, mail }`) or whose call takes
values is a person's to call, and is not offered. On a read-only production a call is judged by what its function has
recorded there.

`omniqa write` also makes a steps function, by one rule: where the test it has just had approved has two or more steps
in a row that an approved test has too, word for word and in the same order, those steps become a function and each of
the tests calls it. The run says so under the case, and the lines are in the commit's message:

```text
cart-2: written tests/dev/e2e/cart.e2e.ts (31 model calls, 84.2 s)
cart-2: steps function addToCart (tests/steps/cart.ts): the 2 steps cart-1 and cart-2 share, a call in each now
cart-2: cart-1 and cart-2 replayed with no model call (desktop, mobile)
```

The function goes into the steps file of its group, `tests/steps/cart.ts` for tests tagged `@cart` and
`tests/steps/untagged.ts` for tests without a tag; where the tests are of two groups, the older test's. Its name is the
one thing a model is asked, in one call of the writer's model that is counted with the case's; where that gives no
name a test can call, the function is named by the words of its first step (`clickAddToCart`). No step is planned
again: what the tests recorded for the steps moves into the function's recording, the new test's and, of an older
test's, what the new one has not (a device it does not run on), and each test's recording keeps the call as one step.

A rewritten test is proved before it is kept. Every test the rule changed, and every test that calls a function whose
recording it changed, is run once from its recording on each device it replays on, with a limit of no model call; the
run acts on the product as any run does, on production too, and takes about as long as the tests do. Where one of them
does not pass, every file is put back as it was, the new test stays written with its own steps, and the run names the
test and the reason, a step whose recording did not fit by its words. A run that is stopped while these tests replay,
with Ctrl-C or with its job, puts their files back before it ends (`stopped while cart-1 and cart-2 replayed: each of
them stays as it was`):

```text
cart-2: no steps function for the 2 steps cart-1 and cart-2 share: cart-1 did not replay with no model call on desktop (its step "the cart is empty again" would have asked a model); each test stays as it was
```

Steps a function has already are not written a second time. A new test that has all of a function's steps in lines of
its own calls it. One that has only a part of them, two or more in a row, has the function cut to that part, so that
it can call it: the steps cut off go back into every test that called the function, as lines of their own before and
after the call, with what the function had recorded for them. A function is cut only where every call of it is a line
of a test the rule reads; one that a test changed by hand calls stays whole, and the two tests get a function of their
own. The rule never makes a function longer.

The tests the rule reads are the approved e2e tests of the new test's tier, whatever their group, whose lines are all
lines the writer writes: a test that a person gave any other line is left as it is, and so is a `test.fixme`. A test
is also left as it is where no run without a model can prove a rewrite of it: one the model walks on every run on each
of its devices (its group in `noReplay`, `replay` switched off), one with a step that has nothing recorded, and one
that runs in a native app. The rule reads the tests at the moment a test is approved: `omniqa write` does not go
through the tests a project has already, which is what `omniqa steps` does.

A function's file is every tier's, and its recording is a tier's own. A test that has the whole of a function only the
other tier's tests call is given the call, and the function a recording of this tier, made of what the tests of this
tier recorded. Such a function is not cut to a part of itself: the other tier's tests call it as it is, and the tests
of this tier that share a part of it get a function of their own.

`omniqa steps` applies the same rule to the tests a project has already, all of them at once:

```text
$ omniqa steps
cart-1, cart-2, and cart-4: steps function addToCart (tests/steps/cart.ts): the 2 steps they share, a call in each now
cart-1 and cart-2: steps function openTheCart (tests/steps/cart.ts): the 2 steps they share, a call in each now
cart-1, cart-2, and cart-4 replayed with no model call (desktop, mobile)
steps functions 2, tests rewritten 3; 2 model calls in 41.6 s
```

It looks at each approved test in the plan's order as `omniqa write` looks at a new one, so the steps the most tests
share become a function first, and looks at every test again until none shares two steps in a row with another: a
function cut to a part of itself puts steps back into the tests that called it, which those tests may share. Each
tier's tests are taken apart from the other's, the dev tests first, on the tier's first environment that explores
(`--env <name>` names the one of its tier). The one thing a model is asked is a new function's name, a call each, which
the run counts and the state keeps with the writer's. The last line counts the functions the run made or cut to a part
of themselves: one that the tests of both tiers call from now on is counted once.

Each changed test is run once on every device it replays on, as above, whatever the number of its functions. Tests
that share nothing with each other are proved apart: the tests that call one function the rule made, changed or gave a
caller are one run on each device. Where a test of theirs does not pass, what the rule did to these tests and their
functions is put back, the run says so (`no steps function for …`, as above) and counts it in its last line
(`1 group of tests left as it was`), and the other tests keep their functions. The command ends with 0 either way: the
project is left with what replays.

`omniqa steps --dry-run` says what would be made and stops: each function with its steps and the tests that would call
it. Nothing is written, no model is asked (a new function has no name yet) and no test is run:

```text
$ omniqa steps --dry-run
steps function checkOut (tests/steps/checkout.ts), cut to 2 of its 3 steps, which checkout-1 and checkout-3 would call:
  open the cart
  the total is $9
a new steps function in tests/steps/cart.ts, which cart-1, cart-2, and cart-4 would call:
  click "Add to cart"
  the cart shows one item
dry run: nothing written
```

A dry run reads each tier's tests against the files as they are: steps the tests of both tiers share are said as a new
function once for each tier, where the run makes one function and gives the second tier's tests its call.

A call is not a step the rule shares, and a function calls no other function. So a long flow that two tests share whole
and a third test in part becomes several functions, which the two tests call one after another: the part all three
share, and the pieces around it. The dry run shows them before anything changes.

`omniqa steps --persist` commits the changed tests, the steps files and the recordings of both on the branch under
test, with the run's lines as the commit's message (a pull request where the branch takes no push, and for what a run
on a production-tier environment changed); in CI that is the default, and `--no-persist` leaves the files changed.
Where no two tests share anything the command says so and changes nothing, and a second run after a first finds
nothing left.

The fixer reads a test that has such a call and is shown the lines of the function. Its instructions have a rewrite
keep the call, and one that calls a function the project does not have is refused. A step of a function that a change
of the product broke needs a person: the function is every test's that calls it, and no rewrite of one test changes it.

#### The devices of a test

A device is a project of `omniqa.config.ts`, by its name: `desktop`, `mobile` (the phone: the iPhone 17, emulated on the
pinned Chrome), or any other the file has (`firefox`, a native app's `ios`). `omniqa init` asks the devices of the e2e tests
(`1` desktop, the default, `2` mobile, `3` both) and writes a project for each. An e2e case of the plan names the devices
it runs on in its row's `devices` column: a new case takes the ones the plan's cases run on, and in a plan that names none
the ones the interview was told, with the project of each native app (every project, where it was told none);
`omniqa plan add --device <project>` names them for one case, and the [plan review page](#plan-review-page) sets them
case by case. A test is written with a mark for each device of its row, `*` and the project's name, in its tag list after
the tags:

```ts
test("cart-1: A guest adds a widget to the cart", { tag: ["@cart", "*desktop", "*mobile"] }, async ({ page, agent }) => {
```

A run reads the marks there: a test runs on the projects its marks name and on no other, and a test without a mark (one
written by hand, or before the devices were asked) runs on every project. So a project added to the config later runs no
marked test until a case is given it. A mark is no tag: `omniqa test @cart` takes tags alone, and a device is named to a
run by `--project mobile`. Like its tags, a test's marks are its file's once it exists: written again it keeps them, and
the plan's page changes the row and the file together.

`omniqa write` walks a case in its session on the first of its devices, in the config's order, and first-runs the test
there and then on each other web device of its row: a test is kept once it passed on all of them. Each run replays what the
session recorded, so the other device of a case costs model calls only for the steps that do not fit there (on agentic
runs, as many again as the first run). A step does not fit where an element is not found or takes no action (a link behind
a phone's menu), where the page does not answer an action as it did in the session, or, on an agentic run, where the plan
takes another way. That device was never walked, so this is no change of the product and no heal reviewer is asked: the
step is planned there and recorded as the device's own, beside the first device's actions, which stay as they are. The
test's reviewer judges both, an action that changed nothing on the page marked as such (a control may be dead on one device
alone), and later runs hold each device to its own. So a run fails on another device only where a
step cannot be done there at all, or not in the test's time, or a claim does not hold there. It goes back to the writer
as its feedback (`first run failed on mobile`, with what stopped the step there and why the first device's actions did
not fit, or why the claim does not hold there and what proved it on the first device), whose session stays on the first
device: it words the steps so they hold on both, and where the flow differs on that device the case ends as one that
needs a human, to be given a case of its own there. `omniqa write --project mobile` writes a case on that device alone,
which its row must name. The project of a native app is no part of this: a test meets it at `omniqa test`. A sync and
the fixer run a case on the first of its devices, so a case that runs on the phone alone is written, healed and fixed on
the phone.

An API test has no device: a run gives each API file to one project, the first of the run's projects, so with two
devices the API tests still run once (`omniqa test --project mobile` runs them with that project), and a mark on an API
test says nothing.

A project set up by an OmniQA from before the folders is set up again with `omniqa init`. Until then `omniqa test`
stops where a spec file outside both tier folders still carries `@dev` or `@production`, the tags that said where a
test ran: such a file would otherwise run on every environment, a dev-only test on production among them.

### Test accounts

`.omniqa/test-accounts.yaml` holds the accounts OmniQA signs in with: a name, and its fields. A password or a code is the
name of a variable of `.env`, never its value; who signs in (`email`, `username`, `login`, `user`, `phone`) is a
variable too, or written as it is. It is committed.

```yaml
# The accounts OmniQA signs in with: what each sign-in takes, an email, a username or a phone, with a password or a one-time code (code).
# A password or a code names a variable of .env and is never written here; who signs in may be written as it is.
# environments: [prod] names the environments an account exists on; an account without it is on every one.
# On an environment that allows mutations, a test may change or delete what these accounts own.
demo: { email: $OMNIQA_DEMO_EMAIL, password: $OMNIQA_DEMO_PASSWORD }   # role member; values: docs/readme/readme.md › Accounts
staff: { phone: $OMNIQA_STAFF_PHONE, code: $OMNIQA_STAFF_CODE }        # role admin: a phone and the fixed code the test environment takes
mailed: { email: $OMNIQA_MAILED_EMAIL }                                # role member: a link is sent to its mailbox
pro: { username: "pro-buyer", password: $PRO_PASSWORD, environments: [prod] }   # role member; a subscription bought in advance
```

`environments:` takes names of `product.yaml`'s environments; a name that is none stops the command
(`product.yaml: accounts.pro.environments names staging, which is not an environment (prod, dev)`).

**An account is used only on its environments.** Above, `pro` exists on production alone (a subscription bought there
in advance, say): a case signed in as it is planned on the production tier only (`write_plan` refuses one on another
tier), and a test, a session or `omniqa crawl --account` that signs in as it elsewhere stops with the reason
(`account "pro" is on prod only, not on staging`). The knowledge build and a sync's crawl walk the environment they
crawl as a guest and as the accounts it has, and the build's line names the others
(`crawl staging as guest, free: …; not walked as pro (on prod only)`); the first of those it walks as owns `crawl/`.
Where a step needs some account and names none (`omniqa crawl`, a test the writer signs in), it takes the first one the
environment has.

An account in the file is a test account: on an environment with `mutations: true` OmniQA signs in with it and may
change or delete what it owns. A project with no account does everything as a guest: no signed-in case is planned and
the walks are a guest's. A role is the comment on the account's line, where the models read
it, and an item of `roles:` in `product.yaml`; `crawl.account` names one of the accounts.

**An account holds what its product's sign-in takes**, under any field names. The login step (a test's `logIn`, a
crawl's or a session's sign-in) reads who signs in from `email`, `username` (`login`, `user`) or `phone`, and what
proves it from `password` or `code`:

| The account holds | The login step |
|---|---|
| a `password` | fills the field before the password field and the password, and presses Enter; it held when the password field is gone |
| a `code` and no password (a one-time code that is fixed for testing) | types who signs in into the field of its kind (a phone field for a phone, an email field for an email; never a search box), then the code into the field that asks for it, on the same page or the next one, in one field or a box a character; it held when the page no longer asks for the code. A phone field that starts with the country's code and doubles it when the whole number is typed gets the rest of the number |
| neither (the product sends a link, or a code, to a mailbox or a phone) | cannot sign in: the account is kept, a crawl walks in its place as a guest, no signed-in case is planned for it, and the plan stage says so in one line with what would change it (`code: $NAME` where the product takes a fixed code) |

Either way `crawl.signed_in`, where it is named, has to show. A sign-in in a frame, one that takes its code in the
field the phone was typed into, and a sign-in on another site are not made. Other fields are a test's to read through
`accountFields`.

The file is read wherever `product.yaml` is: its accounts are set into the product's `accounts`, so a test, a prompt
and `accountFields` name them as they did when `product.yaml` held them. `accounts:` in `product.yaml` still loads;
with both, every account is read, and the file's entry is the one read for a name they share. A file that is not this
shape stops the command with one line that names the entry, never its value
(`test-accounts.yaml: demo.password must be $NAME, the name of a variable of .env in capitals: only who signs in (email, username, login, user, phone) is written as it is`).
A value written as it is is still a value of the account: no line, transcript or report shows it.

**`omniqa init` looks before it asks.** The interview has no account questions. In the `plan` stage, after the
groundwork and where no account is known yet, the accounts the team's tests sign in with are offered first
([the team's tests read whole](#the-teams-tests-read-whole)), a question each, at most ten in all with the look's:

```
  Test accounts
  › member1 (shop-e2e › e2e/config.ts): the prod tests sign in as it to pay; none deletes it. Add it, on prod only? [Y/n]
```

Yes writes the account as that file has it: who signs in as it is written there, the password or the code as the
variable the suite reads it from (`OMNIQA_<NAME>_PASSWORD` where it reads it from none), the environments it exists on,
and the comment `role member; <what its tests use it for>; <what they change of it>; values: shop-e2e › e2e/config.ts`:

```yaml
member1: { username: "member1", password: $SHOP_PRO_PASSWORD, environments: [prod] }   # role member; the prod tests sign in as it to pay; none deletes it; values: shop-e2e › e2e/config.ts
```

Then the index is searched for the passages of the repositories and the
documents that speak of signing in, seed data or test users (a handful; crawled pages are left out), and the `writer`
model reads them in one call whose schema takes a name, the names of fields out of `email`, `username`, `phone`,
`password` and `code`, and the number of a passage: there is no place for a value. Whatever way the product signs in
counts: a password, a phone or an email with a fixed one-time code, an email or a phone alone. A proposal is kept where
its passage is one of those shown, its name is one an account may have and is no word of the passage that is more than
letters, and its fields say who signs in; five at most. Each is one question, under the `Test accounts` heading of the stage:

```
  Test accounts
  › Found a test account in docs/readme/readme.md › Accounts. Add it as "demo", role member? [Y/n]
```

Yes (Enter) writes the entry: its variables named after the account (`OMNIQA_DEMO_EMAIL`, `OMNIQA_DEMO_PASSWORD`;
`OMNIQA_ACCOUNT_<n>_…` where the name gives no variable name), the role `member`, and where its values are written as
the line's comment. You paste the values into `.env`: none passes through a line OmniQA prints or a model's answer, and
the transcript names the passages, not what they say. `.env.example` gets a line for each variable, and the keys step
names those still missing. A name or a role is changed in the file. No, and the end of piped input, is no account.

Where none is found, or each is refused:

```
  Test accounts
    No test account found in the repository or the documents.
    Add accounts to .omniqa/test-accounts.yaml now and press Enter, or press Enter to go on as a
    guest only.
  ›
    none  No signed-in page is tested, and what changes or deletes something is done as a guest
          only. Add accounts to .omniqa/test-accounts.yaml any time, then run omniqa init.
```

With `test_repos:` the first line names them too (`No test account found in the repository, the team's tests or the
documents.`), and a suite the groundwork did not read whole apart (`No test account found in the repository or the
documents; shop-e2e was not read whole (the tests row above says why).`). The second sentence and its wait are a terminal's (stdin a TTY): the file is read again at Enter, and a plan is made with
what it holds. Piped or closed input is asked nothing. With no account either way, the stage says what the project
gets (the `none` row) and goes on: nothing here stops it. `omniqa plan --approve` asks nothing and a round with
`--feedback` revises the plan that is there, so neither looks for an account.

**Accounts added later.** `state.json` keeps the names of the accounts the plan was made with (`plan.accounts`,
written when a planner round ends) and of those the knowledge build had (`knowledge.accounts`); a plan or a build an
older OmniQA made keeps no list and is taken to be made with the accounts the project has. Where the project has an
account the plan lacks, `omniqa status`, `omniqa test` and `omniqa plan` say so and do what they were asked:

```
$ omniqa status
2 accounts were added since the plan was made (pro, admin): run omniqa init
$ omniqa init
omniqa init: resuming at stage plan: 2 accounts were added since the plan was made (pro, admin)
```

`omniqa init` on a project past its plan then goes back to the `plan` stage with that sentence as the planner's
feedback: one round on top of the plan as it stands (a case found again by its title keeps its id, its status and its
test), your approval, the keys step for the new variables, the knowledge build (its walks as each account) and `omniqa write` for what was added. An account taken out of the file is not
handled: its cases fail to sign in, and `omniqa plan --feedback` is the way.

A GitHub workflow passes a job only what its `env:` names, and a variable can reach a project after `omniqa init`
wrote its workflows: an account's, the mailbox's. The `plan` stage therefore writes OmniQA's own workflows again with
the names the product now reads, beside the ones a file passes already, and says so under `Workflows`: a row for each
file (`.github/workflows/omniqa-dev.yml  passes OMNIQA_DEMO_EMAIL and OMNIQA_DEMO_PASSWORD to its jobs`) and the one
step that is left, the secrets under Settings → Secrets and variables → Actions. A workflow changed since OmniQA wrote
it is left as it is, and a step prints the lines to paste under `env:` in each of its jobs. `omniqa doctor` (and the
keys step, which runs it) names what a workflow still lacks, with the line to add:
`--  .github/workflows/omniqa-dev.yml does not pass OMNIQA_DEMO_EMAIL, OMNIQA_DEMO_PASSWORD to its jobs, …` (a tier's
workflow, where the jobs are; the workflow that starts the tiers hands its secrets over whole). A GitLab job gets every
variable of its project.

#### A visitor's sign-in

A test's `logIn` and a session's sign-in are a visitor's: where something lies over the login form, nobody could type into
it, and the sign-in stops before it types anything:

```
could not log in as free: the login form is covered by div "We use cookies…": a visitor answers that before signing in, so it is a step of the test before the login
```

What lies over the form is given three seconds to leave by itself (a page's loader). A notice that waits for an answer
(cookies, an age to confirm) is the test's own step, before its `logIn`, as a visitor answers it:

```ts
await page.goto("/");
await agent.do("accept the cookie notice");
await logIn("free");
```

A product may show its notice over the login page alone, and none on a guest's other pages: no step before a `logIn` meets
it on the page the test opened. Such a test opens the login page, answers the notice there and signs in:

```ts
await page.goto("/login");
await agent.do("accept the cookie notice");
await logIn("free");
```

A session that is refused a sign-in goes back to the page it was on: the refused sign-in had opened the login page, which no
step of the test led to, and a step recorded from there would be one the test never reaches. Its refusal names both ways.

`omniqa write` writes it so. Its session opens as a guest, answers the notice in a `do` step and signs in or signs up after
it (`login`, `sign_up`; `omniqa_login` in an MCP session), and it is refused a sign-in at open while a notice covers the
login form. A sign-up goes through the product's API, where there is no form to look at: at open it is refused while one
layer, fixed in place, lies over the whole page, since a product shows a member no notice and one that covers the page then
would never be answered. A test's own `signUp()` looks at nothing: the step before it is the writer's to write. The same
holds for what lies over a page on a first visit (a tour): a step where it shows. What only stands beside the flow and
blocks nothing (a bar at the foot of the page, a tip) is left alone. A crawl's sign-in is no visitor's flow and types as
it did.

### The team's tests read whole

Each `test_repos:` repository is read whole in the `plan` stage's groundwork, once a commit: the `writer` model, with
`skills/read-tests.md`, lists its files, searches them and reads them (`list_files`, `search`, `read_file`, 24 calls at
most, the report due while 4 are left, so that a report the read refuses for its form can be sent again), and reports the
accounts its tests sign in with, ten at most (one the suite has but no test signs in as is left out): who signs in, as the
file that holds the account writes it; the variable its password or code is read from; the environments of `product.yaml` it exists on, by the tests
that sign in as it; what its tests use it for and what they change of it. It reports too how the suite tests a flow that
deletes an account, the [mailbox](#a-mailbox) its tests read letters on, and the helper they act as the product's admin
with ([admin actions](#admin-actions); a read made before these were reported is made again at its commit, once). The report is written above the titles in `.omniqa/knowledge/tests/<name>.md` with the commit it was
read at; listing the titles again keeps it, and a new commit of the suite is read again (a folder outside git, at every
plan). The groundwork's row says what it found (`tests  40 tests  shop-e2e (12 files; read whole: 3 accounts)`), or why
nothing was written (`not read whole: its report was refused: $.accounts[0].signIn is required, and 5 more problems`;
`it ran out of steps`): the run's steps are in `.omniqa/runs/`, and the next plan reads the suite again.

```
## How the team's tests use accounts and test data

- read from commit 1a2b3c4
- account member1, in e2e/config.ts: username "member1", password $SHOP_PRO_PASSWORD; on prod only; used for: the prod tests sign in as it to pay; changed by: none deletes it
- practice: tests/account-deletion.spec.ts signs up an account through the API first and deletes that one
- mailbox: none
- admin: in helpers/admin.ts
```

**No password reaches the model.** A file git ignores (the suite's `.env`) is not read, and every text a tool shows has
its secrets blanked as `…` first: the values of the suite's `.env` files under a secret's name (password, pwd, token,
secret, key, …) wherever they are written, every value of a `.env` file it does read, a literal given to such a name, and
a literal written as the fallback of an environment variable (`process.env.SHOP_PASSWORD || "…"`), unless it is a
variable's name or an address. A value the report gives for who signs in that the file does not hold is no value (a
variable takes its place), and one it gives for a password is never taken. What a file builds from parts, or keeps
under a name that says nothing of a secret, is not blanked.

The planner follows the read: an account is used on the environments it exists on, as the team's tests use it, and a
flow that deletes an account or changes how it signs in runs on a new account the test makes first, never on a listed
one, unless the team's tests do it on a listed one; where no test can make an account there, the flow is left out with
that reason.

### A mailbox

Where the product sends letters (a link that confirms an address, a one-time code, a reset link), `mailbox:` in
`.omniqa/product.yaml` names the service the tests read them on. OmniQA reads four, each line with the keys the service's
own pages name, and any other through a file of yours:

| `service` | Line |
|---|---|
| [Mailpit](https://mailpit.axllent.org), also a line without `service` | `mailbox: { service: mailpit, url: $MAILPIT_BASE_URL, user: $MAILPIT_USER, password: $MAILPIT_PASS, address: "qa_{random}@$MAIL_DOMAIN" }` |
| [MailHog](https://github.com/mailhog/MailHog) | `mailbox: { service: mailhog, url: $MAILHOG_URL, address: "qa_{random}@$MAIL_DOMAIN" }` |
| [Mailosaur](https://mailosaur.com) | `mailbox: { service: mailosaur, server: $MAILOSAUR_SERVER_ID, key: $MAILOSAUR_API_KEY, address: "qa_{random}@$MAILOSAUR_SERVER_ID.mailosaur.net" }` |
| [Mailtrap](https://mailtrap.io) Email Testing | `mailbox: { service: mailtrap, inbox: $MAILTRAP_INBOX_ID, token: $MAILTRAP_API_TOKEN, address: "qa_{random}@$MAIL_DOMAIN" }` |
| any other | `mailbox: { service: custom, address: "qa_{random}@$MAIL_DOMAIN" }`, its letters read by `.omniqa/mailbox.ts` (below) |

`url` is the server's address, and `user` and `password` its basic authentication, both or neither. `server` is the id of
a Mailosaur server (on its page, and in its addresses) and `key` an API key of the account. `inbox` is the number at the end
of a Mailtrap sandbox's address (`https://mailtrap.io/sandboxes/2564102`) and `token` an API token that can view it
(https://mailtrap.io/settings/api-tokens). A password, a key and a token are written as variables, never as values. `address` is the
shape of a test's own address, `{random}` the part each test makes new: the mail host delivers every address of the domain
to the box, and Mailosaur's addresses are at its server's own domain.

For any other service, `.omniqa/mailbox.ts` reads the letters. Its default export's `letters` takes the test's address and
the line's other keys (their variables read), and returns the letters sent to that address, newest first, each
`{ subject, from?, to?, text?, html? }`; a step calls it every two seconds until its letter is there. With
`mailbox: { service: custom, url: $MAIL_API_URL, key: $MAIL_API_KEY, address: "qa_{random}@shop.test" }`:

```ts
import type { MailboxReader } from "omniqa/test";

export default {
  async letters(address, options) {
    const response = await fetch(`${options.url}/messages?to=${encodeURIComponent(address)}`, { headers: { authorization: `Bearer ${options.key}` } });
    if (!response.ok) throw new Error(`the inbox answered HTTP ${response.status}`);
    const messages = (await response.json()) as { subject: string; from: string; html: string }[];
    return messages.map((m) => ({ subject: m.subject, from: m.from, to: [address], html: m.html }));
  },
} satisfies MailboxReader;
```

Every value a `custom` line writes as a variable is hidden in logs, reports and transcripts, as the built-in services'
passwords, keys and tokens are. Each test then has an address of its own, the `signUp` fixture signs up at it, and the
`mail` fixture reads its letters:

| Call | Does |
|---|---|
| `mail.address()` | the test's address |
| `await mail.fill()` | types it into the page's email field |
| `await mail.expect(/Welcome/i, "Confirm your email")` | waits for the letter whose subject matches, up to two minutes that do not count against the test's time, and fails where it does not say each text |
| `await mail.open(/Welcome/i, /Confirm/i)` | opens the one link of the letter captioned that way in the test's page, as a click on it in the letter does: the browser follows it through its trackers, a redirect or a page of theirs whose script hands it on, so a one-time link is spent once. It must end on the product (its own hosts, or a [host it links to](#hosts-the-product-links-to) with `tests: true`) within five seconds of loading: one that ends anywhere else, or does not open, fails the step naming the host (never the address, which carries the link's token), and the page goes back to where it was |
| `await mail.code(/Your code/i)` | types the letter's six-digit code into the page's code field |

The writer walks them in its session as steps (`mailFill`, `mailExpect`, `mailOpen`, `mailCode`), and the fixer reads them
back. The planner plans the flows a letter proves, on environments whose mutations are on: a new account signs up and
confirms its address, a code signs it in, a reset link opens the form for a new password (a step types no password, so
the test ends there). A letter to an account of `.omniqa/test-accounts.yaml` is never read: its mailbox is not the
test's. Without a mailbox those flows are left out with that reason. A device project has no `mail` fixture.

Where the team's tests read mail, [their read](#the-teams-tests-read-whole) reports the service and the names of its
variables (`- mailbox: Mailpit, in e2e/mailbox.ts; url $MAILPIT_BASE_URL; user $MAILPIT_USER; password $MAILPIT_PASS; domain $MAIL_DOMAIN; start "shop"`:
`password` also for a key or a token, `id` for Mailosaur's server or Mailtrap's inbox, `start` where their mail host takes
only addresses that start so). For a service OmniQA reads, the `plan` stage asks once, under `Mailbox`, while
`product.yaml` has none: `Your team's tests read mail through Mailpit (MAILPIT_BASE_URL, MAILPIT_USER, MAILPIT_PASS,
MAIL_DOMAIN): use the same mailbox? [Y/n]`. Yes appends the service's line (with `shop_omniqa_{random}` as the address's
own part), adds the names to `.env.example` and prints the steps that give them values: copy them from the team's tests'
`.env`, and add them where the CI host keeps its variables (on GitHub the workflows are written again with the names,
as for an account's, and the step that is left stands under `Workflows`). For another
service it prints the two steps that read it: write `.omniqa/mailbox.ts`, and add a `custom` line.

### Admin actions

Some flows start with what only the product's admin can do: a member is given a subscription, the admin deletes an
account, a post is approved. `.omniqa/admin.ts` says what the admin does for a test, through the product's admin API, and
a test runs one of its actions between a user's steps:

```ts
test("shop-9: A member the admin put on a plan sees it on the home page", async ({ page, agent, signUp, admin }) => {
  await page.goto("/");
  await signUp();
  await admin("give plan", { plan: "team" });
  await agent.assert("the page says Plan: team");
});
```

The file's default export names the account that signs in to the admin API, how it signs in, and each action:

```ts
import type { AdminActions } from "omniqa/test";

export default {
  account: "boss",
  url: (site) => site.replace("://", "://admin."),
  signIn: (api, account) => api.post("/api/admin/login", { data: { login: account.login, password: account.password } }),
  actions: {
    "give plan": {
      does: "puts the member on a paid plan",
      args: { plan: "pro or team, default pro" },
      run: ({ api, member }, { plan = "pro" }) => api.post(`/api/admin/users/${member.id}/plan`, { data: { plan } }),
    },
    "delete member": {
      does: "deletes the member's account, which signs in no more",
      run: ({ api, member }) => api.delete(`/api/admin/users/${member.id}`),
    },
  },
} satisfies AdminActions;
```

| Key | Is |
|---|---|
| `account` | an account of `.omniqa/test-accounts.yaml`: the actions run on the environments it exists on, and `signIn` is given its fields, each variable read |
| `url(site)` | the admin API's address, from the environment's; without it, the environment's own |
| `signIn(api, account)` | signs the account in, once a test: `api` keeps the cookies of its answer for the test's actions, and an answer that is not ok fails the step |
| `actions` | each under the name a test calls it by: `does` in a line (the planner and the writer read it), `args` each with what it takes, and `run({ api, member, url }, args)` |

`api` is the request client of an [API test](#api-tests), on the admin API's address. `member` is the account the test
signed up with `signUp` (`{ id, email, username }`, the id as the sign-up's answer held it): an action before a sign-up
fails with that reason. `url` is the address of the page the test is on. An answer `run` returns is judged: one that is
not ok fails the step with what the admin API said, and so does an error `run` throws. After an action the page is
loaded again, so that it shows what the admin did. The step's requests are on a failed test's film, the account's values
are hidden wherever the step is printed, and an environment whose mutations are off refuses the step. On a device project
the `admin` fixture is not available.

**The account a test signed up signs in again** with `logIn` and what `signUp` returned, where a flow needs it (an
account the admin deleted signs in no more):

```ts
const member = await signUp();
await admin("delete member");
const loginError = await logIn(member, { expect: "failure" });
```

The writer walks an action in its session (`admin(action, args?)` on the account the session signed up, the page read
again after it, and `login_again(refused?)`) and writes the steps `admin`, `loginAgain` and `loginRefused`; the fixer
reads them back, and keeps an `admin` step as it is. The planner, its reviewer and a sync's proposals are told the file's
actions and the account they sign in as (the `Admin actions` line): a flow that needs an action the file has is planned
on a new account the test signs up, on a tier where mutations are on and that account exists; one that needs an action
the file lacks is left out with the action that would allow it, and every such flow is left out, with the account that
would allow them, while the project has no account of that name.

**Where the team's tests have a helper for it**, [their read](#the-teams-tests-read-whole) reports its file
(`- admin: in helpers/admin.ts`), and the `plan` stage asks once, under `Admin`, while the project has no
`.omniqa/admin.ts`. Yes has the `writer` model port the helper, with `skills/port-admin.md` and the read's tools (16
calls at most, every secret blanked as in the read): it answers the account and the bodies of the file's functions, and
OmniQA writes the file around them. Before the file is written each body is checked, and none is run: it parses as the
body of its one function, reads no environment variable, imports nothing, sends its requests through `api` and holds no
value of a secret. A draft that breaks one of these is refused with every problem it has, and the model sends it again;
refused twice in a row, nothing is written, and the stage says why and goes on. The file is a draft, and what is left to
do is printed as steps:

```
  Admin
  › Your team's tests act as the product's admin through shop-e2e › helpers/admin.ts: write .omniqa/admin.ts from it? [Y/n] y
    .omniqa/admin.ts  2 actions, as boss: give plan and delete member (5 model calls)
    not ported        createNews: it uploads a picture, and the client sends no file
    1  read .omniqa/admin.ts before a test runs it: a model drafted it from shop-e2e › helpers/admin.ts
    2  add the account boss to .omniqa/test-accounts.yaml: the actions sign in as it
```

A function is not ported where it needs what a step of a test cannot give (something a fixture of the suite made, a
file to upload), and the file names each one at its end. The plan is then made with the file's actions. Without such a
helper, or after a no, the file is written by hand in the shape above; `--approve` asks nothing.

What an action cannot do: hand the test a value it made up (a promo code the admin API generates; a code passed as an
argument works), act for two members in one test, or upload a file. After an action that deletes the member, the
sign-up's own clean-up finds no account to delete and leaves a note under the passing test.

### Hosts the product links to

A product reaches past its own hosts: a sign-in at an identity provider, a mail catcher a flow reads its code in, an API
on another domain. `.omniqa/approved-hosts.yaml` holds them, and it is yours to edit. `omniqa init`, `omniqa knowledge build`,
`omniqa crawl` and every `omniqa sync` add, at the end of the file, each host the product's pages link to or ask that it
does not name yet, and say so (`hosts: 2 new in .omniqa/approved-hosts.yaml, switched off: auth.partner.example, cdn.assets.example (…)`).
A line of yours is never rewritten, and a host no page leads to (the mail catcher) is a line you add.

```yaml
auth.partner.example:
  tests: true        # a test's steps may open it: navigate goes there too
api.shop-cloud.example:
  tests: false
127.0.0.1:8025:      # an address or localhost is named with its port
  tests: true
```

Every host starts switched off: a product links to hosts that are not its owner's, and nothing is opened
there before you say so. `tests: true` lets `navigate` open the host, in a web project, a device project and the
authoring session. A name is that host alone, not the
hosts under it, and a line that is no host (a url, a path, a pattern) is an error that names it. The hosts under the environment's own domain need no line, and on an address or `localhost` every port
counts as the product. The file is committed with the project, and a sync's commit carries what it added.

### Agentic runs and cached runs

The shipped default is cached runs, on both tiers: the recordings replay, and a model is asked only for a step without a
recording or one that misses, where `explore` is on. The executor plans a missed `agent.do` again and the reviewer judges
what it did (a heal); the verifier reads the page again for an `agent.assert` whose evidence is gone. `omniqa init` writes a
`true` for each device of the e2e tests, and a device the line does not name replays. An earlier OmniQA wrote a `false` for
each: a project it set up keeps its agentic runs until that line is changed.

A recording is kept under its step's place in the test and the step's words, and a test's file can be changed by hand all
the same. A step put in, taken out or moved leaves each step after it at another place than its recording's: the run that
comes to the first of them finds its words where they were recorded, moves that recording to the step's place and the ones
behind it as far, once for the test, and says so under the test
(`note  moved step 3 ("add the lamp to the cart") on desktop: it was recorded as step 2, and the 4 recordings after it moved with it; no model was asked`).
No model is asked for it and `explore` need not be on; a persisting run commits the file with that line. The step that was
put in has no recording: it is planned where `explore` is on, and with it off the run ends at that step and says so. The
recording of a step that was taken out stays in the file, as a reworded step's does, so a step that is put back finds it.
A step is known by its words alone here. Of several recordings of the same words the nearest is the step's, so a step put in
before one that reads the same takes that one's recording, and the later one is planned in its place. A recording further on
is a step's only where the test has another one at the step's own place, that of the step taken out there: a new step, or
an assert whose proof no run keeps, takes no later step's. The run on the first project moves the recordings with every
other device's own actions, and a later device's run finds them moved; a device that is not the first moves only what it
alone recorded, in a test marked for it alone. So a changed test that is run on such a device alone (`--project mobile`)
finds nothing at the places of the steps behind the change, and says whose run moves their recordings: once under the test
where a model plans the step
(`note  nothing recorded at the place of step 3 ("add the lamp to the cart") on mobile: its words are recorded as step 2 on desktop, whose run moves that recording to this place: where the test was changed by hand, run it on desktop first`),
in the step's failure where `explore` is off, and in the line of a run that reached its `--max-calls`. A test whose steps are other ones from run to run on one device (a step under
an `if`) has its recordings moved each time they change, with no model asked and a line each time: keep such a step in a
test of its own.

With a device's `replay` at `false` (`replay: { desktop: false }`; `replay: false` for every device, or
`omniqa test --no-replay` for one run) its runs are agentic: every `agent.do` plans through the executor and every `agent.assert`
is checked by the verifier on every run: one executor call for each action of an `agent.do` step that repeats its recording
(two or more for a step that has none yet or does something else: its actions, then done) and one verifier call per
`agent.assert`, about 2 to 4 model calls per e2e test (roughly 1 to 2 cents each at OpenRouter's prices for Sonnet 5.5)
instead of 0. On a real product's production suite, 8 e2e tests took 18 calls in a run (27 while every step still cost a call
to hear that it was done). Measured before that: on another suite, 11 e2e tests took 31 calls and about 40 seconds with 6
workers per agentic run, against 0 calls and 20 seconds replayed. API tests and the `logIn` and `signUp` fixtures do not ask a model and stay deterministic.

The recordings stay the reference. Where a step that has one must be planned again, after a miss or on an agentic run, the
executor is shown how it was recorded (its actions in order, each element [as a user sees it](#how-a-recording-names-an-element),
those this run has done marked: an action on the element a recorded action names, or on the one that stands where it stood,
is done, whatever that element reads today) and told to do the
same where the page still offers it: of several controls that fit the step's words it is to take the recorded one. A
control without words is shown there without its item of a list (`click button without words after "Chair" (in main)`): a
list is a block of the page, which no screenshot shows, the speaker and the thumbs-up under a chat's reply are each kept as
`item 1 of its list`, and an executor that read it took the first button it saw. The
step's words come first: where they describe another element than a recorded line does (the step says the first item of a
list and the recorded one is the second today; the step names an item and its recorded place has another), the executor is
to act on the one they describe. On the web
it is told too, before each decision, which row of the table the element of an action still to do is on the page now, and
what that row says today. A step whose fresh plan has done each recorded action on the element its recording leads to (the
element the executor chose is the one a lookup of the recorded action finds, or it stands where that one stood: the same item
of the same list, or between the same named neighbours; scrolls and waits aside; a click and a check of the same radio
or checkbox are one action, since a model takes either to select it, and a value a model answers with a click counts for
nothing, since a click reads none) ends there: the executor is not asked whether anything is left to do, so it cannot go on
into the next step or add an action nothing needs. (A recording that ended in a wait is repeated with it: the executor is
asked once more, and waits where the page is still working.) Where the product now needs one more action in that step, the
next step meets the page as it was left and is healed there. Where each of those elements is the one a replay would have
found, the plan repeats the recording, which is left alone. A step whose plan does not repeat it, one whose
element reads other words today among them, goes to the reviewer exactly as a replay miss does (but for a new test's
[first run on another device](#the-devices-of-a-test), which records it as that device's own): test rot rewrites the
recording (under the test: `healed  step 2 on desktop after 2 model calls (test rot: …)` with `this run planned the step afresh
and differs from the recording at action 1: …`), a behaviour change fails the test, unsure fails and asks for a human
([a step recorded anew](#a-step-recorded-anew) is that human's answer where the step did what its words say). The
reviewer is shown each element as a user sees it (its role and its words, the words beside it, the texts its step says
around it or its number where others read the same, its place in a list, the heading it is under and the part of the page
it is in) and, for each recorded action
the plan did not repeat, whether an element the plan acted on is the one the recording names, as the lookup found it, or
stands where that one stood under other words. An element
of which neither is said is the recorded one only where the knowledge says so: where the control a step names is gone and the
plan reached the step's goal through a look-alike elsewhere on the page, the product lost a control, which is a
behaviour change and never a heal that calls the control renamed. A control renamed and moved in one change fails the same
way, and `omniqa sync` hands it to the fixer, which reads the commits. An assert whose
recorded evidence is gone passes while the claim still holds, and its recording is left as it was: a result worded anew on
every run is nothing to commit. The recordings of the steps stay current, so `true` for a
device in `replay` (`replay: { desktop: false, mobile: true }`; `replay: true` for every device, or `omniqa test --replay`
for one run) switches it back to cached runs at once, with zero model calls but for an assert whose evidence has changed
since: the first replay asks the verifier about it once and records the new one.

Some groups of tests can be agentic while the others replay. An environment names them in `noReplay`, beside its `replay`:

```yaml
  prod:
    replay: true
    noReplay: ["@paywall", "@chat-quality"]
```

A tag there takes the tests of its group, those whose first tag it is (`omniqa test --groups` lists the groups): with five
tests in the group `@paywall`, the models walk all five on every run, on every device. A test that carries `@paywall` as its
second tag is in another group and replays. This is for what a product makes anew each time: such a test may claim what no
recording can hold (`the reply answers the question that was sent`, `the picture shows what the prompt asked for`). The
verifier judges the claim on the page of that run, and the recording keeps what the first walk quoted, so a different reply
changes no recording and opens no pull request. The steps are held to their recording as on any agentic run, so a step that types says
its words in full: words the model picks anew are another action on every run, which goes to the reviewer. The writer, the
fixer and the reviewer of a test are told when its case is of such a group; every other case is still written to claims that
hold on the next visit.

Such a test costs what an agentic run costs: a model call for each action and each assert, on every run and on every device.
The list is each environment's own, so a group is named on every environment its tests run on, or it replays there; and
`omniqa test --replay` or `--no-replay` switches a whole run, these groups included.

Every run of `omniqa test` ends with a summary ([what a run prints](#what-a-run-prints)): the model calls in all (every attempt,
failed and reviewed steps included; each test's own are on its line), the flaky tests and what a call limit left unrun;
`state.json`'s `lastRuns` keeps them and `omniqa status` shows them.
`--max-calls N` stops a run cleanly: once N calls are spent, a test that would make another is skipped at that call, the
summary names it and the run exits 1. The test's own line says which step asked, and what its replay had missed where it was
a recorded one: `the model call limit of 0 was reached (--max-calls) at step 3 ("click \"Checkout\"") on desktop: replay
missed action 1: no button reads "Checkout"`, so a run that is to ask no model (`--max-calls 0`) says where a recording no
longer fits. A test's calls are on its line whatever ended it, a teardown that failed or did not end in time too. With replay off for its device or its group, CI retries a failed test once (`--retries` wins), and a test that passes on its retry is listed as flaky.

Every step the model explores or heals on a production-tier environment is noted in one more line,
`omniqa: explored on production (production): step 2 "click the Pricing link"`: the run's summary counts them
(`Explored  7 steps on production, a production-tier environment`), and the lines are kept with the run summary (`omniqa status`
lists them under the run) and in the message of the commit the run's `--persist`, the writer or the sync makes.

A refused step fails the test with the environment and the switch named, the same way a denied page does:
`blocked at step 1 ("enter the email"): fill "Email" would change environment "production", which is read-only (mutations: false in product.yaml)`
and for a recording `denied at step 1 (…): recorded action 1 fill label "Email" = "a@b.c" would change …`.

Two actions take a value that reaches past the page, and a page may hold text written for a model, so code keeps each
inside what a test is about, on every environment. `upload` takes a file under the test directory (`tests/`): any other
path is refused before the page gets a file (`upload takes a file of the test directory (…), and "../.env" is outside it`).
`navigate` opens a page of the product's own hosts (the environment's url and the hosts under its registrable domain)
and of the hosts `.omniqa/approved-hosts.yaml` says `tests: true` for ([Hosts the product links to](#hosts-the-product-links-to)):
another site, a `file:` or a `data:` url is refused (`navigate stays on the product (shop.example): "https://other.example/" is on other.example`),
and a written test's `goto` takes a path of the product. The executor reads the line and plans again; a link of the page
that leads elsewhere is still a link it may click.

### What a run prints

`omniqa test` prints a heading per project, then each
test under its file when it ends, then a summary:

```
Tests  desktop on production (production tier)
────────────────────────────────────────────────────────────────────────────────────

  shop.e2e.ts
    ✓  shop-1: A guest adds a widget to the cart and sees it         4.2s    5 calls
       there
         recorded  steps 1 and 2
    ✓  shop-2: A guest renames the cart                              6.5s    2 calls
         healed  step 1 on desktop after 2 model calls (test rot: same flow, new
                 label)
                   replay missed action 1: no button reads "Rename"
                   - click button "Rename"
                   + click button "Rename cart"
    ✘  shop-3: A guest checks out and sees the order confirmed       9.8s    4 calls
         Error: assertion failed at step 3 ("the page says the order is confirmed")
         on desktop: the page still shows the cart
             at async tests/dev/e2e/shop.e2e.ts:21:3
         screenshot  test-results/shop-shop-3-a-guest-checks-out-desktop/test-failed-1.png

  api/shop-api.api.ts
    ✓  shop-api-1: A guest GET /api/items lists the items            0.1s
    -  shop-api-2: A buyer POST /api/orders places an order
         planned for the dev tier alone: not run on production, a production-tier
         environment

Summary
────────────────────────────────────────────────────────────────────────────────────
  Failed       shop.e2e.ts › shop-3: A guest checks out and sees the order confirmed
                 Error: assertion failed at step 3 ("the page says the order is
                 confirmed") on desktop: the page still shows the cart

  Tests        3 passed · 1 failed · 1 skipped
  Time         14.3 s
  Model calls  11
  Explored     7 steps on production, a production-tier environment
  Report       report/index.html
```

- **The heading** names the project and the environment once (`Tests  desktop on staging`), and says so where the
  environment is of the production tier. No line repeats them.
- **A test** is one line: `✓` passed, `✘` failed, `-` skipped; its title, wrapped under itself; its seconds; its model
  calls, where it made any. A test that passed on a retry has a line per attempt (`(retry #1)`).
- **Under a test** come only what changed its recording and what was noted: `recorded  steps 1 and 2` (a first
  recording), `recorded  the reactions of step 1`, `converted  steps 1 to 4: …` (an earlier version's recording, kept by
  [what a user sees](#how-a-recording-names-an-element)), `healed  step 1 …` with the missed action and the difference,
  `re-verified  step 5: …` with the verifier's reason, `note  …` for a throwaway
  account's teardown, for a page that had not finished its work when a replay acted on it and for the recordings a run
  moved with a test [changed by hand](#agentic-runs-and-cached-runs). A step planned or verified again is every agentic run's routine and is no line: at a terminal one
  line under the output says how many files are running and the step a test just finished, and the JSON report
  (`test-results/omniqa-run.json`) keeps every step's line.
- **Under a failed test**: its error, the lines of its stack that are in the project's own files (the report keeps the
  whole stack), and where its screenshot is. A test whose time (`--timeout`) is up in a step says which step it was in and
  how far that had got:
  `Test timeout of 120000ms exceeded at step 1 ("open the menu") on mobile, 12 model calls into it; last error: …`.
  Where a model had not answered by then, the line ends with that: `…; a model had not answered for 215 s`.
  Under a skipped one: the reason.
- **Files** run side by side and print one after another: the first with a result prints as its tests end, a file that
  ended meanwhile prints whole when its turn comes. What a test itself printed (`console.log`) is under its file's name.
- **The summary** lists each failed test with its reason, the flaky tests and what a call limit left unrun, then the
  counts, the time, the model calls in all and, on a production-tier environment, the steps the model explored there.
  Its last row, in a run where a test failed or passed only on a retry, is the entry of
  [the run's report](#the-report-of-a-failed-run).

A pipe and a CI log get the same lines, without the colours and without the line of what is running. `--reporter=json`
alone prints the summary only; `--list` prints the titles and runs nothing.

### The report of a failed run

A run of `omniqa test` in which a test failed, or passed only on a retry, writes a folder of pages, and so
does the run of `omniqa sync` (the deploy job's) in which a test failed, whatever the fixer makes of it afterwards:

```
report/
  index.html     the run: its counts, a card per kind of test with a link to its page, the failed tests by name
  e2e.html       the e2e tests of the run (a browser's and a native app's)
  api.html       the API tests
  e2e/…          the pictures and the animations of the failed e2e tests
```

In GitHub Actions and in a GitLab job each kind's page is also written as one file that carries its pictures (below).

A kind has its page when the run had tests of that kind. The page lists the failed tests, each a row with its title
that opens into the whole of it when it is clicked, then the tests that passed only on a retry with the attempt that
failed, then the others as a list. `← Back` returns to the run's page.

| Page | A failed test on it |
|---|---|
| `e2e.html` | its error; its frames beside its steps in the test's own words, each step with what was done in it (`Click "Add to cart"`), how (replayed, planned, healed), its model calls and its seconds, the failed one marked with its reason; the frames play while the test is open (1.5 s a frame, 3 s on the last, then from the first again), the action of the frame on screen marked; a click on an action shows that action's frame, `‹` and `›` step through, Play starts again; `steps.webp` downloads the animation; Full screen shows the pictures as large as the window, up to 1920 pixels wide, with the same buttons (`✕` or Escape closes it, the arrow keys step); the console and the network lines of its page; the command that runs it again with the browser on screen. A test written by hand that acts through `page` itself has no steps: its error, the page as it was left, the console and the network lines |
| `api.html` | its error and the requests the `api` fixture sent: method, path, status. No picture: there is no screen |

**The frames.** A test that acts through `agent` is filmed while it runs: a frame right before each action and one when
an assert ends, the last 40 kept, and dropped when the test passes. A frame is drawn with a ring and a dot where the
action lands (the ring is drawn on the picture, never added to the page under test), red for an attempt that was refused
or that failed, and two lines under the picture: the step, then the action or why it failed. A value that is a secret
is `[redacted]` in a caption; the picture shows what the page shows. A frame costs a replayed action about 30 ms on the
sample shop; beside a planned step's model calls it is nothing.

**The pictures and the animation** are made when the report is written: OmniQA starts its pinned Chrome once after the
run and draws the frames in a blank page of it, each as a WebP as wide as the window was (at most 1920 pixels, so the
full screen view has nothing to stretch; quality 0.9, which looks as the JPEG at 0.82 of earlier versions and is half
its size on a plain page) and all of a test's as the animated WebP `steps.webp` (1.5 s a frame, 3 s on the last, a loop;
the stills themselves, drawn again narrower where it would pass 5 MB). A picture is loaded when its test is opened. On a
machine without that Chrome (`omniqa install` was never run there) the frames are written as they were taken, with no
ring and no animation, and the page says so. The first 30 failed tests of a run get pictures.

- Nothing opens by itself: the summary's last row names `report/index.html`.
- The report on disk is always the last run's: a run removes the older one before it starts, and a run in which every
  test passed at once writes none.
- `--screenshot off` leaves the report without pictures: the steps and the errors alone.
- The report stays out of git: `report/` is in the `.gitignore` `omniqa init` writes, and the folder holds a
  `.gitignore` of its own, so a project set up before the report existed needs no change.
- In CI it is part of the artifact each job `omniqa init` writes keeps after a failed run (`omniqa-dev-e2e-auth-results` and the
  like, a name per tier, type and group of e2e tests; `omniqa-dev-api-results`; `omniqa-deploy-results`; a GitLab job's artifacts), and covers that job's tests. A GitLab whose Pages serve job artifacts opens `report/index.html`
  in the browser from the job's artifacts, and any other offers them as a download; GitHub hands an artifact over as a zip,
  to download and open. Both delete artifacts after their own
  period. A CI file an earlier version wrote keeps `test-results` alone: add `report` to the paths its job keeps.
- **A page in one file, in CI.** In GitHub Actions and in a GitLab job `omniqa test` also writes each kind's page as one
  file that carries its pictures, `report/omniqa-<tier>-<kind>-report.html` (`omniqa-prod-e2e-report.html`: the tier of
  the run's environment; a run of one group, as each e2e job of `omniqa init` is, has the group after the kind:
  `omniqa-prod-e2e-auth-report.html`), and the deploy job's `omniqa sync` writes `report/omniqa-sync-<kind>-report.html`. That page has
  no `← Back` and no animation (its frames play from the stills).
  - **GitHub.** The jobs `omniqa init` writes keep each as an artifact of its own with `archive: false` (and leave it out
    of the zip): an artifact that is one file opens in the browser from the run's page, for whoever can read the
    repository, and `omniqa test`'s job summary names it. A CI file an earlier version wrote has no such step: add one
    per job, as `omniqa init` writes it.
  - **GitLab.** The page is in the `report` folder a failed job keeps, and the last line the run prints is its
    address: `omniqa test: the report in one file: https://gitlab.com/<project>/-/jobs/<job>/artifacts/file/report/omniqa-prod-e2e-report.html`
    (`omniqa sync: …` in the deploy job; a line per kind where a run had both), in the job's log just above GitLab's own
    lines about the artifacts it keeps. It is the job's own address of one file
    among its artifacts, so it answers once the job has ended, to whoever can read the project, and a run that passed,
    whose job keeps nothing, prints none. What it shows is the instance's: the page itself, in the browser, where GitLab
    Pages serve job artifacts (for a private or internal project the instance also needs Pages access control); elsewhere
    GitLab says the file "could not be displayed because it is stored as a job artifact" and offers it as a download,
    and the file downloaded is the whole page. A CI file an earlier version wrote needs no change.
- A `report/` folder that holds something else is the project's own: a run neither removes it nor writes into it, and
  the summary's row says the report was not written.
- On a public repository's CI (GitHub's, or a GitLab project whose visibility is public) no report is written, and the
  summary's row says so: an artifact there is anyone's to download, and a frame shows whatever the page showed.
- The first runs `omniqa write` makes of a new test, the fixer's runs of a test it rewrote, and `omniqa generate`, write no report.

### How a recording names an element

A recorded action keeps what a user sees of its element and nothing of the page's markup: no css selector, no test id, no
id and no class name. Markup changes with every rework of a page; what a user goes by changes when the product does.

```json
{ "verb": "click", "reaction": "screen",
  "seen": { "role": "button", "name": "Remove", "under": "Team", "in": "table",
    "twin": { "nth": 2, "of": 3, "near": 2, "nearOf": 3, "shows": "words", "alike": 3, "listed": true,
              "beside": [{ "words": "Grace Hopper", "apart": 1 }] },
    "item": { "nth": 2, "of": 3, "lists": 1, "row": 2, "after": "", "before": "", "under": "Team", "in": "table" } } }
```

| Kept | What it says |
|---|---|
| `role`, `type` | what it is to a user: a button, a link, a textbox, a checkbox…, or `clickable` for a plain element the page shows the hand cursor on; `type` is its tag where the role does not say it (`input:email`, `div`). Controls are alike only where both are the same: a `<button>` and a link with the role of one that both read "Add" are each the only one of its kind |
| `name` | its words, as the element table names it: what it shows, its label, a field's label or placeholder (never what the field holds); empty for an icon |
| `under`, `in` | the heading it stands under, and the part of the page it is in (`dialog "Choose media"`, `navigation "Top"`, `table`) |
| `after`, `before` | the named controls before and after it, of a control that is alone in its words or has none |
| `twin` | where others read the same: which of them it is and how many they are, whether it shows words or a picture, and the words beside it that none of the others has (`beside`, three at most, each with how many controls stand between) |
| `bare` | of a control without words: a digest of the picture it shows (`picture`), how many show the same, and its number among those without words. Its picture is what it draws: the shapes of an svg, an icon font's glyph, a picture's file, and of a control that draws nothing itself the picture file of its background. What it is drawn on is none: a gradient, or a background behind a drawing, is another one under the pointer, which rests on a button after a replay has clicked it. A recording that 0.45.4 or an earlier version made keeps `icon` in its place, a digest that counts the background, and is found by it as that version found it |
| `between` | of a control that reads as others do, or has no words as others have none, where nothing beside it tells it from them: the texts around it that its step's words cover, those before it (`after`: it stands after them) and those after it (`before`), each no further away than the next control alike. They find nothing: they say whether the control found without them is still the step's (more on it below) |
| `item` | the item of the list it is in: which item, which control in it, and where the list stands |
| `by: "item"` | the element is the control of its kind in its item of its list, while the list has as many items as it had and that control still has no words (or reads as it did): kept of one of many controls without a word that show the same picture, where nothing else tells them apart |
| `by: "place"` | the element is whatever stands at its place in its list, whatever it reads: kept of a step whose words name a place (`open the first project`). `"from": "end"` in its `item`: that place counts from the end of the list (`open the last message`); `"from": "both"`: it may count from either, kept of every item but the first that the executor said to count from the start and of the first of several that it said to count from the end, until the step planned again on a list of another length shows which; its number, `nth`, counts from the start either way. `"as"`: the kind of list it was counted in, whose items are ones the page marks as items of a list (`item`), the controls themselves (`control`) or plain blocks that hold them (`block`) |
| `frame` (beside `seen`) | each iframe on the way to it: what it is called (its `title` or `aria-label`) and which of its page's frames it is |

A replay looks for the element on the page as it is, by these. Nothing is scored and no nearest match is taken: each rule
finds exactly one element or refuses.

1. Its role and its words, where one control has them (capitals and spacing aside, and around a `[redacted]` gap).
2. Where several have them and one had them when recorded: the one under its heading in its part of the page, else the one
   between the same neighbours.
3. Where several had them when recorded: the only one that shows a picture (or words); the one with the recorded words
   beside it, about as near as they stood; the one at its number, while they are as many as they were.
4. Without words: the one that shows its picture; where several show it, the one after the same named control, then the
   one between the same two; else its number among those without words, while they are as many as they were.
5. By its item (`by: "item"`): the item at its number in the only list under its heading, or in the list between the same
   two named controls, while that list has as many items as it had (`its list has 4 items, 3 when recorded`: with a new
   first item every item is another); in that item, the control of its kind, while it has no words as the recorded one
   had none. One that reads something now is another control (`the button at its place reads "Delete", and it had no
   words`).
6. By its place (`by: "place"`): the same item of the same list, and in it the control of its kind, whatever it reads.
   Counted from the end (`"from": "end"`), that is the item as far from the last one as it was: recorded as the last of
   four messages, it is the fifth of five. A list too short for it is a miss (`its list has 2 items, and it was item 3
   from the end`). Counted from both (`"from": "both"`), it is that item while the two counts point at one, in a list as long as
   it was, and a miss in any other (`its list has 5 items, 4 when recorded`). To a place, an only item that the page marks as
   one (an `li`, a row of a table's body) is a list of one: a place recorded on it is looked for in the list of several that
   stands there later, and the other way round. Its list is the nearest one whose items the page marks so, and the nearest blocks of
   any kind where it marks none; the items are counted in the order a user sees them; a list of another kind than the
   recorded one (`as`) is not its list (`0 lists where its list was, 1 when recorded`); and a heading that says how many its
   list holds is the same heading under another number.
   It is taken once the same element has stood at the place for half a second on end: a page fills its list item by item,
   and the last one so far is not the last one. So such a step takes half a second longer on
   a replay (a second after a recorded `wait`), and a list that does not stop changing within `missTimeout` is a miss (`its
   list is still changing: nothing has stood at its place for 500 ms on end`). An item that comes later than that half second
   is not waited for.
   Where the page takes the element away before the action is done on it (it draws its list anew), what stands at the place
   then is looked for in the same way, for the ten seconds an action has, and where none stays long enough the step is a
   miss as well, with nothing done.
   A tick or an untick is judged on the box it was made on, wherever the page moves that one with it (a thing that is done
   goes to the end of its list), and not on the one that stands at the place by then.

**A step that names a place.** `open the first project` means whichever project is first on the day of the run, and `open
the project "Apollo"` means Apollo wherever it stands. The executor says which with every action on an element (`by`, one
more field of the answer it already gives, so no call is added): `name`, or a place, counted from the start of its list
(`place`: the first, the second) or from its end (`end`: the last, the second to last). The newest and the latest are
places too, at the end of the list where the newest stand. A place is followed only where the step's words do not say
what the element reads, or where several controls read the same (`click the first Open link`): a step that names its
control by its words is never kept by its place, since a link put before that one would then be clicked in its place with
nothing said. A replay by place asks no model. Under a `deny` list the very element it is about to act on is judged
first, as a planned action's is: by its words, by the address it leads to and by what its Enter would send (`denied at
step 1 ("open the first project"): recorded action 1 click link "Apollo", item 1 of its list under "Projects" is link
"Delete all projects" today, which matches deny pattern "delete" for environment "prod"`).

- **The end it counts from.** `open the last message` and `open the fourth message` name the same one of four, and the
  executor says now and then of the last one, or of the second to last, that it counts from the start; asked a second time
  in one step, it may name the other end. So one end alone is kept only where the other could not be meant: of the first
  item of several where the executor says that it counts from the start, and of any other item where it says that it
  counts from the end. Every other place keeps both counts, and so does the only item of a list that was said to count
  from the start: it is the first and the last. While the list has as many items as it had, a replay takes
  the item that stands at both; once it is longer or shorter they are two, and the step is planned again, never done on
  the one it may not have meant. That plan settles it: its item stands at one of the two counts, the reviewer is told at
  which (`stands where the element of recorded action 1 stood, counted from the end of its list, which has 5 items and had
  4 when recorded`), and the healed recording keeps that end alone. The price is one plan and one heal for each such step
  (`open the second project`, `the fourth message` of four, `the first project` of an account that has one, or where the
  one project stands after a tile of its list that makes a new one), the first time its list is longer or shorter; from then on it replays with no model
  asked. Where a list got such a tile in between, and no item of its kind, the step is settled from the end it does not
  mean: name the item by what it reads there. A recording that an earlier version made keeps the count it has.
- **A list of one.** One project is a list too where the page itself says that it is an item of a list: an `li` of a
  `ul` or an `ol`, a row of a table's body, an element with `role="listitem"`, or one with `role="row"` inside a table
  or a grid role (a row of column headers is none). `open the last project` recorded on an account with one project then
  opens the last of two on a later day. The only item is the first and the last, and of `open the last project` the
  executor says now and then that it counts from the start, as it says `open the first project` does: a step that it
  said so of keeps both counts, is planned again once on the day there are two, and replays from the end that plan
  showed from then on. It is the nearest such list,
  whatever the blocks around it hold: a side bar beside it, or the section of one team beside the section of one
  project. The price is a page of cards that hold one link in a list each (`choose the first plan`), which looks the
  same: the step is kept in its card's own list, and under a heading of its own that card is found again wherever it
  stands, not the plan that is first on the day of the run. Name such a card by what it reads.
- **The order a user sees.** A chat that is drawn from the bottom up holds its newest message first and shows it last. A
  place is counted as the list is drawn: where every item stands above the one the page holds before it, or before it in
  its line, the list is counted the other way round, and `open the last message` is the one at the bottom. A list drawn
  from its end in several lines, and one whose items the page orders one by one (the `order` of a flex item), are counted
  as the page holds them.
- **The list the page marks.** A project's name and its owner are two links of one item, each in a block of its own.
  `open the first project` counts the projects: its list is the nearest one whose items the page marks as items of a
  list (the same marks as for a list of one), and the nearest blocks that hold a control each only where the page marks
  none. The price is a page whose sections are the items of a list and hold cards of plain blocks: `open the second card`
  is counted among the sections, and in its section the card is found by its words, or by its number among the section's
  controls where no control reads so. Name such a card by what it reads.
- **The kind of list.** A place keeps the kind of list it was counted in (`as`): items the page marks, the controls
  themselves, or plain blocks that hold them. On a day with no project, the two links an empty page offers in the list's
  place (`Create a project`, `Import`) are a list too, of another kind: the step is planned again, never done on `Create
  a project`. The price is a product that draws the same list with other elements (a `ul` where blocks were): its step is
  planned again once.
- **A heading that counts.** `Messages (3)` is `Messages (4)` once a message has come. Where no list stands under the
  recorded heading, the place is looked for under the same words with the count left out: a number in brackets, and a
  number that is the length of its list (`3 messages`). `Top 10` over three items is no count, and under `Top 20` that
  step is planned again.
- **No list.** An element in no list has no such place and is kept by its words. A lone block built of plain elements
  (the one card of a grid of `div`s) is no list of one: nothing on the page says that a second one would stand beside it.
  Recorded on one such card, `open the first project` is not the first of two cards on a later run: the step opens the
  card it was recorded on, by its words, or is planned again.

**Rows that stand side by side.** In a list whose rows have no block around each
(`Lamp $10 [Remove]  Chair $10 [Remove]  Desk $10 [Remove]`), nothing in the page ties a row's words to its control. The
Chair's Remove is the second of three that read "Remove", and that number is what finds it (rule 3). The same holds for a
control that stands before its words with no label (`[ ] Lamp  [ ] Chair`) and for a button without words in every row
(rule 4). The number is right while the rows are the same ones in the same order. With three other rows, or the same
three in another order, the second Remove is another row's, and its number does not say so.

So say the row in the step. Where the step's words cover a text around such a control, the recording keeps that text and
the side it stands on: "Remove the Chair from the cart" keeps `"between": { "after": ["Chair"], "before": [] }`, the
control stands after "Chair". A replay finds the control as before, by its number, and then asks the texts: the control
is the step's only where at least one of them still stands around it, on its side, and none of them stands around
another of the controls alike. Anything else is a miss, and the step is planned again by its own words.

| The cart on a later run | 0.41.0 | Now |
|---|---|---|
| the same rows; `Desk Chair Lamp`; a new line or a new button in every row | the Chair's Remove, no model | the same |
| a row more or a row fewer, wherever: their number says nothing | planned again | the same |
| `Chair Desk Lamp`, the three in another order | the Desk's Remove, no model | planned again: `number 1 of the 3 that read "Remove" stands after "Chair", and number 2 was found by its place among the same` |
| `Lamp Rug Desk`, another row in its place | the Rug's Remove, no model | planned again: `no text around those that read "Remove" reads "Chair"` |

The texts only check. No control is found by them: where its number finds none, it is a miss with the texts as without
them (a new first row plans the step again, whatever the step says). So a replay takes no control that 0.41.0 would not
have taken, and some that 0.41.0 took in another row are planned again.

- A step's words cover a text where they say more than half of its words, whatever their capitals ("the office chair"
  covers `Blue office chair`, "the chair" does not). A word of one character covers a text only where the step writes it
  as the page does: "Choose the M" covers a size `M`, and the "a" of a sentence covers no `A`.
- On each side the texts are looked for no further than the next control alike (where one of them is left on the page,
  as far as the page goes). A text without a letter (a price, a count) is none, and neither is one that also stands past
  another of the controls alike.
- What a step says of the list covers no row's text: a heading, but where each of the controls alike has one of its own,
  and what stands outside the block that holds the control and the next ones alike (a "Cart" in the navigation).
- Nothing else is kept: "copy the last answer" in a chat keeps no answer, and "copy my question about how long delivery
  takes" keeps the question and no word of the reply under it, which is another text on every run. A step that says
  another row ("open the one below the Desk") keeps that row's text only where it stands next to the control. Of several
  in one row that nothing tells apart (two checkboxes after each name), the first after the row's words keeps them and
  the others keep none.
- A step that 0.41.0 recorded keeps no texts until it is recorded again, and a `between` that another version of OmniQA
  wrote in another shape is read as none: such a control is found by what else is kept of it.

What it costs, and where it does not help:

- A step that says its row is planned again, once, where the control at its number does not stand after the row's text
  any more, also where a user would see the same row: it has another name now (`Armchair`), or a second row reads
  "Chair" (`number 3 of the 3 that read "Remove" stands after "Chair" too, …`). The plan is recorded with the texts as
  they are then.
- The words of a step can cover a status, its verb too ("Open the menu of the login issue" covers a status `Open`).
  "Choose the M that is in stock" keeps `M` and `In stock`: the M's button stands while one of the two is around it, and
  the step is planned again once another size is in stock too.
- The row has lost its control and a new row follows it (`Lamp [Remove]  Chair  Rug [Remove]  Desk [Remove]`): the second
  Remove of three is the Rug's, and it stands after "Chair" too. It is taken, as in 0.41.0.
- Under which heading the control stands is asked as in 0.41.0 (rule 3): among those under its heading where they stood
  under several, and not where all of them stood under one. The Chair moved from the cart to a list "Saved for later"
  below it, with three buttons on the page as before: its Remove is the second of three, stands after "Chair", and takes
  the Chair off that list.

A refusal is a miss, in the lookup's own words: `replay missed action 1: no button reads "Pay now"`,
`3 read "Remove", one when recorded`, `none that reads "Remove" has "Grace Hopper" beside it`. It goes where a miss always
went: the executor plans the step again, and the reviewer decides between test rot and a behaviour change
([agentic runs and cached runs](#agentic-runs-and-cached-runs)). So a wrapper around the element, other class names, a new
banner above it, a new control beside it and rows in another order change nothing for a replay (but for a control that
only its number tells from those alike, above), while a control under other words is a miss, which the reviewer is told
with where the new one stands (`stands where the element of recorded action 1 stood`), and heals as test rot. That is
never said of another row's control: where a recording keeps the texts its step says around the control ("Chair"), the
Remove after "Rug" does not stand where it stood, whatever its number in the list.

Of two controls without words the reviewer is also told whether they show the same picture
(`neither has words, and both show the same picture`, or `and the two show different pictures`). Where one stood, others
stand: under each reply of a chat a speaker and a thumbs-up, each the first button of its pair, are the same place as far
as a recording keeps it, and a step that names the thumbs-up is not healed by a click on the speaker. The same picture
under the text the step says (the reply to another message, once the messages come in another order) is that step's
control at another number, and heals. Where no digest of a picture is kept of one of the two (a button drawn by its style
alone, a native app's row), the line says only that neither has words; and so where one of the two digests is an earlier
version's (`icon`) and they differ, since the same drawing on a background is another digest there. A miss by the texts around such a control counts
the ones that show its picture: `number 2 of the 3 without words that show its picture stands after "Chair"`.

A page the lookup cannot read: a control inside a closed shadow root or drawn in a canvas has no row and no description, as
before. One of several controls that nothing a user sees tells apart, in no list, is found by its number among them, and
is a miss once there are more or fewer of them.

**Recordings an earlier version made** name an element by locator candidates (a test id, its role and name, its label, its
text, a css path) and a fingerprint. They load as they are. The first run that replays such a step finds the element once
more by those, keeps what a user sees of it in their place and writes the step back, with no model asked
(`converted  steps 1 to 4: elements kept by what a user sees, no css path or test id` under the test). A persisting run
commits them as it commits a first recording, as `test: convert 3 recordings`; the test run of `omniqa sync` is such a run,
and says `converted: the earlier recordings of 3 cases` under its tests.
A step whose element those locators no longer find goes the way of a miss, and its heal is recorded in the new way. A
second project converts only a layer of its own. A native app's recordings are kept and converted the same way, by the
rows of its screen ([native apps](#native-apps-device-projects)).

### A step's reaction

A recording keeps, with each action, what the page did in answer when it was recorded: `"reaction": "address"` (the url
changed, a fragment included), `"screen"` (the url stayed and the title, the visible text or a row of the element table
changed: a scroll the action caused is one) or `"none"`. A scroll and a wait have none. Only the word is kept, never the
url.

Every run holds an action to it, cached or agentic, on the web and on a device. An action recorded with a reaction that
changes nothing fails its step, and nothing more is done in it:
`behavior changed at step 1 ("click the Contact us link"): click link "Contact us" changed nothing on the page; when recorded it changed the page's address`.
The change is waited for within `missTimeout` (five seconds) and, on the web, past it for as long as a request the page made
since the action has no answer, three minutes at most: an answer that takes a while is no change of behaviour. An event
stream and a socket stay open by design and do not count. A long poll does: on a page that keeps one open, an action that
changes nothing takes the three minutes to fail. A page that asks every few seconds whether its result is there, and shows
nothing meanwhile, has `missTimeout`.
Code decides this, so no reviewer is asked and nothing heals it; `omniqa sync` hands the case to the fixer as it does every
behaviour change, and it is a regression unless the deploy's commits explain it. Only whether the page answered is
checked: `address` against `screen` is not compared, and a reaction where `none` was recorded changes nothing.

On an agentic run the executor is told after each action what it changed (`Last action: nothing on the page changed`),
and never reaches a step's goal another way when the control the step names did nothing. Where the address stayed and the
screen changed, it is also told what the action took off the screen and put on it: the rows of its table that went and
that came, each kind once with how many of it, and the lines of the visible text no such row says, eight a side at most;
and whether the element the action was done on went with them
(`Gone from it, with the element the action was done on: button "Close", 12 × clickable "00:05 Reel"; and the words "Choose media". New on it: clickable "00:05".`).
The model reads the page only as it is when it is asked: told no more than that the screen had changed, it took a list
of the page behind a picker its click had closed for the picker's own, and clicked that one's first item too. A row
whose state alone changed (a box ticked, a field filled) is in neither list, and nothing of this is said after a scroll
or a wait.

A recording written before reactions were kept is filled in by the first run in which its step passes
(`recorded  the reactions of step 1` under the test), and a persisting run commits it as it commits a first recording. The
test run of `omniqa sync` is such a run: the first sync after the upgrade carries the recordings, though its deploy
changed no test. A second project writes them only into a layer of its own; where it replays the default project's actions it is held to
the reactions recorded there, except on a new test's first run on it, where a step the page does not answer is recorded as
that project's own ([the devices of a test](#the-devices-of-a-test)).

What it does not see: a page that changes by itself (a carousel, a countdown) answers for a dead control, and a reaction
the viewport does not show is recorded as `none` and never checked. A reaction recorded wrongly (on a product that was
already broken, or a change that only happened to fall into the wait) is put right by deleting that step's entry in
`tests/__recordings__/`: the next run records it again.

### What the executor sees

Every executor call carries a screenshot of the screen beside the numbered element table and the visible text, and, for a
step that has a recording, how it was done then ([agentic runs and cached runs](#agentic-runs-and-cached-runs)). A row of the
table says its element's kind and its words, and the screenshot shows where things are. Rows that read the same as another
row also say where their element is, its centre in the screenshot's pixels:

```
e23 | button | button | at 538, 557
e24 | button | button | at 566, 557
```

A button without words is the row `button | button`, and under each reply of a chat there are several: nothing else the
executor reads tells the thumbs-up from the speaker beside it. A row that reads like no other says no place.

On the web the screenshot is taken again until two in a row are the same picture, for a second and a half at
most, and the table is read again where it moved: a page in the middle of a transition (one step of a form sliding out for the next) is painted as it
was while its elements are the new ones already, and a model shown that picture answers for the old page. A screenshot taken at the
moment the page goes elsewhere by itself (a checkout sends it back) is taken again on the next document. An action on an element (`click`, `fill`, `select`, `check`, `upload`, and `press` with a ref) also names the point
where the model sees the element in the screenshot, and the engine confirms on the live page that a click there lands on that
element before anything runs. A `check` leaves a box that is checked as it is, else clicks it, and reads its state again only
where the element is still on the page: a form that swaps a chosen option for its summary has taken the radio away. On the web the table and the text hold what the page's iframes show too, those of another site
among them (a payment provider's card field, an embedded sign-in), to any depth: a step on such an element is recorded with
the frames that lead to it and replays like any other. A frame of another site is a process of its own, and the browser sends
a pointer there once that process has said where the frame is: a click made sooner goes to the page around the frame, which
counts the events it was given, and is then made again. A frame of another site that answers nothing within two seconds
(its own script is busy) is left out of the table and the text, and of a crawled page's file. The topmost element at the
point must be the element, inside it (open shadow roots, slotted content and iframes included) or a label of it; on a native app the point must be inside the node's bounds
and agent-device must not report the node covered (a `press` names no point: its key goes to the app). The driver's own click
follows the same rule: a hit on the element's label is a hit on the element, so a radio or a checkbox the page hides under its
label (an `sr-only` input in a card) is checked through the label a user clicks. A refused point runs
nothing: the executor reads one line naming what is there, never where the element is, and plans again on a fresh screenshot
(it may scroll, close what is in the way or answer `blocked`). A point on another element names that one (`… the topmost
element there is p "Cart: 0 items"`) and one on an element the page has since removed or rendered again says so (`… it is
no longer on the page`). On the web a point on another row of the table, or inside it, names that row:

```
point (567, 557) is not on e23 "button": it is on e24 "button"
```

An executor that names one of several rows that read the same and points at another of them answers the row its point
is on next. A point on the element under something else says what covers it, and on the
web adds whose it is to answer:

```
point (812, 440) is not on e3 "Add to cart": it is covered by div "We use cookies…" (an overlay is in the way: a notice a visitor answers first is a step of its own before this one, and a modal that only shows now and then is turned off through cookies: or localStorage: of the environment in product.yaml)
```

The step budget (25 decisions by default) bounds the retries; a step that runs out fails with the last refusal as its reason:

```
step budget of 25 exhausted at step 2 ("add the product to the cart"); last error: point (812, 440) is not on e3 "Add to cart": it is covered by div "We use cookies…" (an overlay is in the way: …)
```

The table and the screenshot show the screen, not the whole page: what lies below is reached by scrolling, one decision a
scroll. On a phone a page with one row wider than the screen is laid out in a viewport larger than the screen (Chrome makes it as large as
the screen shows of the page zoomed out all the way), and a bar at the bottom of that viewport is below the screen until the screen
moves there, as it does at a user's first scroll: the table holds what the screen shows, a row's place and a point are told on the
screen, and a replayed action moves the screen to its element as it scrolls a page to one. `scroll` takes `down` or `up` for a screen at a time (560 pixels on the web) and `bottom` or `top` for that end of the
page, so a footer on a long page is one action and not a decision per screen. On the web a scroll is a wheel turned where
the pointer is. Where the page itself cannot move that way (an app's shell holds its own scroll still, and its panes
scroll: a chat's messages over its box, a dialog's text) and the pane in the middle of the screen can, the pointer is put
there first, as a user puts it, so the scroll moves that pane wherever the last click left the pointer; the executor is
told `can scroll down` or `up` of the page and of that pane. A pane beside the middle, and a pane of a page that scrolls
itself, move only with the pointer on them. On a native app `bottom` and `top` are one swipe, as `down` and `up` are.

The verifier reads a screenshot taken right before its call, once the picture stands still as above, and the screenshot decides for quotes of the page's text: one that
the screenshot does not show (behind a dialog, covered, cut off) proves no claim, while the url, the title and the table's own
attributes (a field's value, a checkbox's state, a link's target, a label) still count. The evidence it records is still
a text quote, so a replayed assert matches text without a model (an assert with a `timeout` records that its result came,
as below). A quote the verifier left words out of (`Order 1042 … is on its way`, `[...]`) is matched by the words on both
sides of the ellipsis, which no page writes there. One it put together from several places of the page (a dialog's heading, its buttons and its
note: joined by a dash or by nothing at all, a part in quote marks) is recorded as its parts, one a line, each of two words at least where
nothing marks its end; a replay looks for a recorded quote as it stands. White space counts for nothing in a quote, when it is recorded and on a
replay: a price the page writes in two pieces of markup reads `$399 .99` in the page's text and `$399.99` in the screenshot, and either is a
quote of it, also on a device whose page writes it in one piece. A confirmed action records [what a user sees of its element](#how-a-recording-names-an-element), and a replay
takes no screenshot. Where an element's words hold an account's
value or a secret (a link that reads `Sign out demo@…`), the recording keeps a gap there, `[redacted]`, in its words and in
the words kept around it (its heading, its neighbours, the words beside it): a replay matches the words around the gap,
whichever account is signed in, and words beside it that were the value alone are not kept. Neither are the texts a step
says around a control (`between`), none of them, where one holds such a value: around the gap,
`Ada Lovelace's workspace` reads as every other owner's, and that control is found as 0.41.0 finds it, by its number
among those alike or by its item of its list. The screenshots the model reads go to the model
provider with the page text, and no transcript, recording or run summary holds them. A failed test still leaves its own images
under `test-results/` (the failure screenshot on the web, a native test's `screenshot.png`, in `test-results/<file>-<title>-<project>/`), which
`omniqa init` gitignores.

**Controls that are none by their markup.** The table lists links, buttons, fields and the elements that carry a control's
role. On the web it also lists a plain element the page shows the hand cursor on (a `div` or a `span` with a click
handler, as many products build a card, a tab or a row of a list), as `clickable`:

```
e45 | clickable | Blue widget
```

The outermost element with the hand is the row, once, named by the first 80 characters of its words (its picture's `alt`,
where it has no words); a link or a button inside it keeps its own row. A page that shows the hand everywhere (a rule on
the body), a label whose box has a row, an element the page hides and one without a word are no rows. A click
on such a row is recorded on its element, by its words, so a replay finds it wherever the page has moved it; of two that
read the same each is kept with what tells it from the other, as any control is. What a click on it does is not known, so a read-only environment
(`mutations: false`) refuses it like a button's. A crawled page's file lists these rows with the others.

**A disabled control, and a page that is still working.** A control the page has disabled (`disabled`, its own or its
fieldset's, or `aria-disabled="true"` on it or around it) is a row like any other, and says so:

```
e12 | button | Continue | disabled
```

An action on such a row is not tried: the executor reads that it is disabled, and the two ways on. Where the page needs
something first (a field to fill, a box to tick), it does that. Where the page is working (it says that it generates or
sends, it shows a spinner, it disabled the control because of what was just done), it answers `wait`: the page is looked
at, with no model call, until it has changed and come to rest, a minute at most, and then the executor is asked again. The
waits of one step stay three minutes at most together; a further one is refused, and the executor is told to say what the
page is still doing (`blocked`).

A recorded `wait` says that the page was working there, and a replay goes by it. The wait itself is over once the network
is idle, five seconds at most, so a page that has become fast is not waited for. Then, on the web, the element of the next
action, in that step or in a later one, has three minutes to be there and enabled, and an assert that comes before it has
as long for its recorded evidence. Where the recording has no wait, an element has `missTimeout` to be there: a broken flow
fails as fast as it did. One that is there and disabled by then has the three minutes to be enabled all the same: the run
that recorded the click had a model's seconds before it, and a replay has none (a wizard's Create button, disabled until
its picture is made). What the driver says of a recorded action it could not do is said with its step
(`not done at step 12 ("click Create and chat"): recorded action 1 click button "Create and chat": … element is not enabled`). Of an element the driver quotes there (what lies over the action's own) an
attribute is kept for 60 characters and an address up to its query: a frame's address is one visit's parameters, a session's token among them, and
the line is kept with the failure in `.omniqa/state.json`. On a test's first run on [a further device](#the-devices-of-a-test) an element has `missTimeout` after a
wait too, as one which that device keeps behind its menu would never come: the step is then planned there, and the executor
waits where the page is still working.

None of these waits counts against the test's time (`--timeout`), nor does the time past `missTimeout` that an action's
answer takes ([a step's reaction](#a-steps-reaction)).

**The time a model takes** does not count either. A test's time (`--timeout`, else two minutes) is the product's and the
browser's: it stands still while a model is asked and goes on with what was left of it once the answer is there, so a test
whose steps are all planned is not cut short by slow answers. What limits the models is the step budget. A model that never
answers still ends the test: one call stops the time for as long as the test's own timeout at the most, then it runs on,
and the error says that a model had not answered ([what a run prints](#what-a-run-prints)). A `deadline` on the model
([model roles](#model-roles)) ends such a call sooner.

**A page that has just opened.** A replay does a recorded action the moment its element is there, and a page shows its
first button before it is done opening. A hint that comes with the page's data and goes at any click was closed by the
first click of the person, or of the walk, that recorded the test; on a replay that had clicked before the hint came, it
lay over the next step's button until that click ran out of time (`… intercepts pointer events`). So before an action on a
page at another address than the one its last action began on (the page a test opened with `page.goto`, the page a click
led to), a replay gives the page the time to come up: until the page's first requests are answered and nothing new has
come on its screen for half a second since (its element table and its text, digits aside), `missTimeout` at most. That is
half a second on a page that stands still and longer on one that is still loading, with no model call, and it is part of
the test's time.

The first action after `signUp()`, `logIn()`, `admin()` or a step of `mail` waits likewise, whatever the page's address:
what these do between two steps leaves another page than the last action began on. A sign-up loads the page again where it
is, and a chat put another message box in the place of its first a tenth of a second later, at about the moment a replay
typed the next message: one that went into the first box was gone, and its step was planned by a model. How much moved on
the page before says nothing of this one either ([a page that has not finished](#what-the-executor-sees)): nothing is
waited for by it, and a step that is planned notes nothing of it.

No action after it on the same address waits for that, and no step the executor plans, which has had a model's time. A
scroll and a key pressed on the page wait as a click does; a recorded navigation and a recorded `wait` do not. A step that
an assert with a `timeout` counts from has waited for its page already (below), and a native app's screen is not waited
for. Its limits: a page that the product or the test's own code loads again at its own address is not waited for; a layer
that comes later than half a second after the page's last change is met as it was before; and a page that keeps a request
open from the start (a long poll) is acted on after `missTimeout`.

**A page that has not finished.** A step the executor plans has a model's seconds between two actions, and a replay has
none: it writes the next message of a chat a second after the last one, while the reply to that one is still being
written. A product that takes no Enter meanwhile keeps the message in its box, and the step passes all the same, on what
the reply changes on the page. So a step that is planned notes of an action that the page had finished first: more moved
on the page after an earlier action on the same address than before that action (typing dots, a loader, the cursor of a
reply that is being written: what keeps moving, as [an assert that waits](#what-the-executor-sees) counts it), and no more
did when this action was done. The recording keeps that with the action:

```json
{ "verb": "fill", "value": "Are you there?", "reaction": "screen", "gone": ["moving"],
  "seen": { "role": "textbox", "name": "Message" } }
```

Before such an action a replay gives the page the time to finish: until no more moves on it than before the earlier
action, for half a second on end, since a page may show its work a moment after the action that starts it. That is half a
second on a page that has finished already, and three minutes at the most, of which `missTimeout` is part of the test's
time and the rest is not. A page that has not finished by then is acted on all the same, and the test says so under its
line ([what a run prints](#what-a-run-prints)):

```
note  step 3 ("write the next message and press Enter") on desktop waited 180 s for the page to
      finish what it was doing, and more moves on it still than before: going on
```

From there on the page is taken as it is, so a later action of the test does not wait three minutes again for the same.

An action without the note is done at once, as it was. Only a step that is planned writes the note: a recording made
before it was kept replays as it did until its test is written again or its step heals. A recorded navigation and a
recorded `wait` take no note. Its limits: what moves is what the browser animates without end, so a page that works with
nothing moving (a loader that a script moves, a request in flight) is not seen to work; work that takes the page to
another address is not waited for; and on a page where more moves for good once its work is over (a reply that brings a
pulsing button) nothing is seen to finish and nothing is noted. A native app's screen is not counted.

**An assert that waits.** A result the product is still making when the step runs (a generated image, an export, a
payment being confirmed) is no failure of the test that asks about it a moment early. Such an assert says how long its
claim may take to come true:

```ts
await agent.assert("the generated image is displayed", { timeout: 180_000 });
```

`timeout` is in milliseconds. Through the models the verifier looks at the page again until the claim holds or the time is
up, about ten times at most whatever the time (first after a ninetieth of it, then twice as long each time, a sixth of it at
most apart: every 30 seconds at the end of three minutes), so a result that is there passes at once and one that never
comes fails with the verifier's last reason.

The wait ends before its time once nothing is being made. At each look the verifier also says whether the page shows that it
is still working on the result: a loader, a progress bar, a text such as "generating" or "uploading", a control disabled
while it works. Where looks in a row find the claim unproven on a page at rest, the last of them five seconds or more after
the first (a product may need a moment before it shows that it has started), the assert fails and says why:

```
assertion failed at step 3 ("the generated image is displayed"): nothing on the page was still being made, so the wait ended after 6 s of its 180 s: the gallery is empty
```

The claim is then worded for something this page does not show, or the step before it started nothing. A product that makes
its result without a sign of it on the page is at rest to the verifier too, and an assert on that result ends early.

A chat's reply, a generated text or a picture is another one on every run, so a quote of it would never be on the page
again. What such an assert records is that the result came, and not a word of what it says, nor anything of the page's
markup: no class name and no test id, as with [the element of an action](#how-a-recording-names-an-element). OmniQA counts
the page's blocks by what a user sees of each, its kind:

| Part of a kind | What it says of the block |
|---|---|
| its tag, with an explicit role | `div`, `img`, `li[role="listitem"]` |
| `words` or `picture` | what it shows, with all that is in it. A picture is an image, a video or a canvas of 32 px or more each way, or a block of that size whose background is an image file; an icon is none. A block that shows neither has its tag alone |
| `left`, `right`, `across`, `centre` | where what is filled in it sits (a bubble's background, a picture): on one side of the block, as wide as the block, or with room on both sides. A block with nothing filled in it has no side |
| `filled` | it is itself what is filled: the bubble in its row |
| `moving` | something in it keeps moving: the cursor that blinks while a reply is written |

It counts them before the step that started the result and at every look after it, each time with the blocks that came
since: a block that shows something, did not before the step or was not there, and shows what the page did not show then
(a list that the page builds anew whole has not come). The verifier points at the result in its screenshot, and the
recording keeps the block there that came: how many of its kind came, how many of the kind there were before (left out
where there was none), and that what kept moving meanwhile (typing dots, a loader) is gone:

```
appeared: 1 × div words left, 2 before; gone: moving
```

Of the blocks at that point the outermost that came is taken, so a reply of three paragraphs is one block, and the innermost
where the result is a picture. The number is one more than any page had that stood still between the step and the result:
where the page shows a sent message as a block of the reply's kind (both on one side), the reply is the second
(`appeared: 2 × li words`).

A claim that counts its results says how many came. The verifier points at one of them and answers the number the claim
names, and the recording keeps that so many of the kind came:

```
appeared: 4 × img picture, 32 before; gone: moving
```

A replay waits for all four, so a batch that lost one fails (`3 of 4 new img picture came within 300 s`). Where fewer of
the kind came than the claim counts, nothing is counted and the evidence is the verifier's quote: a proof of one would pass
on the first picture alone. The number is the claim's, so it is said there in plain words (`four new pictures appeared in
the gallery`).

A replay (`replay: true`) waits for just that, as long as the `timeout` says, with no model call: so many new blocks of that
kind since the step, nothing left that keeps moving and did not before the step, and the page standing still for a second
(digits aside, or a page with a clock on it never would), so a reply that is still being written is waited for. A result
that does not come in time fails the test in words that say what was missing (`no new div words left came within 180 s`);
where a model may look (`explore`, `--heal`), the verifier looks once more, and a result that came as another block is
recorded anew.

- The count starts at the last step that did something on the page, so the assert goes right after the step that starts the
  result. A step between the two that only waits or scrolls starts nothing: the count goes on through it, and typing dots that
  come and go while a step waits are recorded as gone. On a replay the step the count starts at begins once the page stands
  still and has as many blocks of the result's kind as the recording says there were before, and the count starts when its
  first action has found its element there and enabled: what the page shows until then (a chat's greeting, which comes a few
  seconds after the chat was opened) would count as a result. A page that has fewer of them now (the account's list was
  emptied) is waited for as long as `missTimeout`; then the step goes on, and the count starts from what is there.
  Where a fixture does something to the product in between (`admin`, a mail step, `logIn`, `signUp`), there is nothing to
  count from: what came is no longer that step's doing alone, and the evidence is a quote.
- A page that waits can have as many blocks as the one with the result: a card for each picture to come, a line in the
  reply's place that says it is being written. No count tells the two apart then, and what the page says of its work does.
  The verifier names those words at each look that finds the claim still pending, and the recording keeps them as gone,
  without their numbers (`Generating image` of `Generating image... 14%`):

  ```
  appeared: 1 × img picture, 2 before; gone: "Generating image"
  ```

  A replay waits for the block and for the words to go: it passes neither while the page says that it is working nor on a
  page in between that says nothing and has no result yet (`"Generating image" did not go within 300 s`). The words are the
  product's own, the same on every run, and never the result's: only what the page with the result no longer says is kept,
  three phrases at most, none of fewer than four letters and none that holds a secret. Where the page shows its work with
  no words (a spinner that a script moves), there is nothing to keep. Like the count, the words are held against the pages
  the walk saw: a moment with neither the words nor the result, which only a later run meets, passes for the result. A run
  that verifies the assert again (a heal, a test's first run on a device) looks when the page says nothing of its work any
  more, so the words the recording has are held against that run's pages like those its own verifier names.
- It says that a result came and is finished, not that it is the right one: an error that a chat shows as a reply passes for
  a reply. What holds on every run (the reply's Copy button) is another assert after it, without a `timeout`.
- A walk is slower than a replay: a model answers at every step of it, and a replay may see a page the walk never saw (a row
  that says who is answering, of the reply's kind, before the reply). So a test's first run, which `omniqa write` makes on
  each device of the case, has the verifier look once at the page on which the recorded blocks have come: one model call
  for each such assert. Where the claim does not hold there, the assert goes on as on the walk and records what proves it
  (`appeared: 2 × div words left`).
- A block on a side counts as one `across` as well, and one `across` as one on either side: a bubble is as wide as its row
  on a narrow screen and for a long reply, and a proof recorded on a wide screen holds there.
- A picture is one that came wherever the page shows it, inside a control as well: a thumbnail in a button that opens the
  picture is the result, and is recorded as one also where it was there by the time the assert first looked. What a control
  reads is its label, and says nothing of a result.
- What keeps moving is what the browser animates without end (a CSS animation, the Web Animations API). A loader that a
  script moves, or an animated image, is not seen moving, and nothing of it is recorded.
- A recording an earlier version made names the block by its markup (`appeared: 1 × div.reply; gone: div.typing`). It is
  waited for as that version did (the tag with its test id, else with its role and class names) and stays as it is while it
  comes; the run that verifies the assert again (a heal, the case written anew) records what a user sees.
- Where nothing can be counted, the evidence is the verifier's quote, as in any other assert: a picture drawn again in the
  same place, a result that was there the moment its step was done (no page stood without it: a click that opens a page on
  which the result already is), a result inside an iframe, a native app. A replay then waits for those words, so claim what the page says the
  same way each time (`the page says the picture is ready`). Where it says no such thing, `omniqa write` leaves the case to a
  human, who can put its group into the environment's `noReplay`: the model then judges the result on every run.
- A quote that the page showed while the result was still awaited is not recorded: a replay passes on a quote the moment the
  page says it, so a heading that comes with the click would pass before anything is made. That is a quote which a page said
  at a look that found the claim not to hold, or which a page said that stood still between the step and the result. The
  run says so under the test, and the assert has no recording, so every run asks the model (and fails where none may be
  asked) until the claim names what the page shows only once the result is there:

  ```
  note  nothing recorded for step 4 ("two new pictures are shown"): the page showed "Today" while the result was still awaited, …
  ```

  Nor is a quote recorded that the page says nowhere, in its text or in its table: the verifier read it off the picture (a
  field's hint, the words in an image), and no replay would find it. The run says so at once, `omniqa write` to its writer
  at the step:

  ```
  note  nothing recorded for step 15 ("the message box shows the hint Chat with me..."): the page says "Chat with me..." neither in its text nor in its table …
  ```

  A recording an earlier version made of such a quote is replayed as it is: delete the step's entry in the recording file
  to have it proven again. So is a proof that came before the result on a test's first run where nothing else proves the
  result: it stays, a later run passes on it, and the line says that in place of `every run asks the model`.
- Words that were on the page before the step, and are there still when the assert begins, prove no result: a chat that
  keeps the reply of the run before shows them at once, whether it answers or not. On such a run the verifier looks
  where a model may (`explore`, `--heal`), and where none may the test fails as stale (`evidence "…" was on the page
  before the step, which proves no result`). A verifier that is asked on such a run is told which words stood there, so
  that it does not take the result of the run before for the new one. A run that has no such words recorded (a test's
  first) holds each look of the verifier against the page before the step: one that quotes only words which stood there,
  with no new block where it points, found no result, and the looks after it are told which words they were. Words that
  go with the step and come back with its result (a line that says `Saved` again once the saving is over) are waited for
  as ever, and so is a quote of which one line is new. So a product that answers in the words of the run before costs a
  look of the model on every run: claim what the page says only once the result is there.
  On such a first run the page before the step is all of it, scrolled away or not: on a phone, a gallery with the clip of
  the run before begins below the screen when the step's button is pressed, and a look that quotes that clip once the
  screen shows it found no result. A new block where the verifier points is the result, whatever the page says elsewhere.
  For recorded words, what counts as shown is what was in view: an earlier result that the step scrolls into view still
  passes for the new one on a replay.
  A native app, where nothing is counted, and an assert that follows a fixture go by the words alone.
- A result can be a new block on the desktop and be drawn in place on the phone. Where a test's first run on
  [another device](#the-devices-of-a-test) finds no new block, the quote is recorded as that device's own evidence.

The wait is the assert's own: like the wait for a letter, it does not count against the test's time (`--timeout`, or what
the test gave itself with `test.setTimeout`, which is its time again once the wait ends). An
assert without a timeout looks once, as before. `omniqa write` gives a timeout only to an assert on a result the product
makes (five minutes at most), and `omniqa_assert` takes one too.

## Mobile web

```ts
projects: [
  { name: "desktop" },
  { name: "mobile", device: "iPhone 17" },                                                    // the emulation tier: any vendored descriptor on the pinned Chrome (Firefox's two run on Firefox: see Firefox below)
  { name: "android-web", android: { serial: "emulator-5554" } },                              // the chrome-on-android tier: the real Chrome of a device adb lists (serial optional)
  { name: "ios-safari", platform: "ios", app: "com.apple.mobilesafari", device: "iPhone 17" }, // the ios-safari tier: Safari on a simulator through agent-device
],
```

Three tiers, each a project:

| Tier | Config | What is real | Needs | What the agent sees |
|---|---|---|---|---|
| emulation (default) | `device: "<descriptor>"` (any but `Desktop Firefox` and `Desktop Firefox HiDPI`, which run on Firefox, below) | The viewport, scale, five touch points, `pointer: coarse`, the user agent with its platform and client hints, on the pinned Chrome; an iPhone descriptor is a layout and user-flow check on Blink, not Safari's engine (the previous WebKit tier was Playwright's desktop WebKit with a mobile layout, not iOS Safari either) | nothing | the page as on desktop: DOM, network, console |
| chrome on android | `android: { serial? }` | Chrome for Android itself, on an emulator or a device, driven over `adb forward` and the DevTools protocol; nothing is emulated over its screen, `--headed` means nothing there, Chrome keeps running after the run | the Android SDK's `adb` (`ANDROID_HOME`, or on PATH) and one booted device or emulator with Chrome (`serial` picks one of several); an environment served on this machine is reversed to the device (`adb reverse`, a port the device picks) | the page as on desktop: DOM, network, console |
| ios safari | `platform: "ios", app: "com.apple.mobilesafari"` | iOS WebKit on a simulator: agent-device opens Safari on the environment's url, `navigate` opens a path of the site | a Mac with Xcode and its iOS platform, or a Mac behind `agent-device proxy` ([docs/devices.md](devices.md)) | the page's headings, links, buttons, fields and text as Safari's accessibility tree reports them, beside a screenshot; no DOM, network or console; `logIn` is not available (the form is on the page, `agent.do` fills it); `api` runs from this machine |

`omniqa test` runs every project, each e2e test on the projects its marks name and each API file once ([the devices of a test](#the-devices-of-a-test));
`omniqa test --project mobile` one of them. The same
`agent.do` steps replay from the recording: a project without actions of its own follows the
first project's (the default layer) and, when those miss, heals behind the reviewer into its
own `projects.<name>` layer of that step (the first run `omniqa write` makes of a new test there records them
[without a reviewer](#the-devices-of-a-test)), so a desktop heal never touches mobile's actions and
vice versa; an assert's evidence is shared until a project's differs. A step's first run on a
project other than the first writes only that project's layer. A recorded element the phone
hides (a link behind a menu) misses within `missTimeout` instead of waiting out the action's timeout: that first run, or a
heal, records the phone's own way. Reports and errors name the
project (`healed step 1 ("…") on mobile after 4 model calls`). `omniqa generate --project mobile`
records first runs in that layer. A typo in a device name fails at config load with suggestions; `android` with a `device`
or a `platform` is refused. `omniqa doctor` names each tier: what a descriptor emulates, Chrome's version on the Android
device, Safari on the simulator. `omniqa crawl` stays desktop-only: the generator plans from routes and forms, which do not
change with the viewport.

## Firefox

```ts
projects: [
  { name: "desktop" },
  { name: "firefox", device: "Desktop Firefox" },   // the gecko tier: stock Firefox over WebDriver BiDi
],
```

A web project whose descriptor is Firefox's (`Desktop Firefox`, `Desktop Firefox HiDPI`) runs on the Firefox release OmniQA pins
(`packages/browser/browsers.json`), downloaded by `omniqa install firefox` from Mozilla's archive into `~/.cache/omniqa/browsers`
(the dmg on macOS, the tar.xz on Linux; `--with-deps` installs its libraries on Ubuntu and Debian) and driven over W3C WebDriver
BiDi, which stock Firefox speaks natively: no patched build, no mapper. The fixtures, `agent.do`, the recordings, the netmap and
the console lines are the ones Chrome's driver gives; the specs do not change; `omniqa doctor` checks the pinned Firefox for such a
project and names the tier. What differs on Firefox:

- No touch or mobile emulation: `isMobile` and `hasTouch` are refused (a mobile descriptor runs on the emulation tier, Chrome), as
  are `permissions`, `colorScheme: "dark"` and `reducedMotion: "reduce"` (no WebDriver BiDi command for them; the browser runs light
  with no reduced motion). The viewport, `deviceScaleFactor`, `userAgent`, `locale`, `timezoneId` and `geolocation` (granted on the
  base url's origin) apply.
- A refused navigation names Firefox's error (`NS_ERROR_CONNECTION_REFUSED at …`) where Chrome says `net::ERR_CONNECTION_REFUSED`; a
  failed resource logs no `Failed to load resource` console line (the netmap sees its status); an uncaught error is a `pageerror`, a
  CORS or mixed-content line a console error; console messages render objects as on Chrome (`{a: 1} [1, 2]`).
- `fill` types key by key (Firefox has no insert-text command), so a controlled input sees one `beforeinput` per character; a
  line break is put in by the document instead (typed, it would be Enter and submit a one-line input), with an `input` event and
  no `beforeinput`. `press("Shift+a")` types `A` (WebDriver shifts the character), where Chrome's driver types `a`.
- A string given to `addInitScript` runs inside a function: a top-level `var` or `function` of it is no global, as it is on
  Chrome. Assign to `window` for a script that both browsers run.
- `request.postData()` is `null`: WebDriver BiDi's request event carries the size of a body, not the body.
- A drag from the page into a frame of another site is not one gesture: such a frame takes its input in its own browsing
  context (the mouse where the point is, the keyboard where the focus is), so the moves on the way to a point in it are
  sent as the last one. A click, a fill, a key and a hover there are what they are on Chrome.
- A screenshot comes in device pixels; `scale: "css"` on a HiDPI viewport is not honoured (the executor's screenshot says
  its own scale, so its points land).
- A page that asks for a sign-in over HTTP (`401` with `WWW-Authenticate`) is the 401 itself; Chrome fails that navigation
  (`net::ERR_INVALID_AUTH_CREDENTIALS`). An environment's `httpAuth` answers the challenge on both.
- Windows is not supported (Mozilla ships an installer, not an archive), as Chrome's install is not either.

CI runs the driver and web suites a second time on Firefox (`OMNIQA_DRIVER=firefox` picks the driver in the test helpers); the
Firefox tests skip locally until `omniqa install firefox` ran.

## Native apps (device projects)

```ts
projects: [{ name: "desktop" }, { name: "ios", platform: "ios", app: "com.apple.MobileAddressBook" }, { name: "android", platform: "android", app: "com.google.android.contacts", device: "Pixel_9" }],
```

A project with a `platform` (`ios`, `android`, `macos`, `linux`) runs its app natively through
[agent-device](https://github.com/callstack/agent-device) (pinned, see `DEPENDENCIES.md`): `app` is a bundle id, package
name or build path, `device` the simulator or emulator name (default: the booted one), `remote` the base url of an
`agent-device proxy` on another host (its token in `AGENT_DEVICE_DAEMON_AUTH_TOKEN`). `product.yaml` environments may name
the build per platform under `apps:` (`apps: { ios: com.example.staging }`), which wins over the project's `app`. An `app` that
is a browser (`com.apple.mobilesafari`, `com.android.chrome`) makes the project a mobile web tier: the browser opens on the
environment's url, `navigate` takes a path of the site, and the executor is told the page's rows come from the browser's
accessibility tree ([Mobile web](#mobile-web)). Chrome this way is the tree-only route, unlike an `android` project (the full page
model over the DevTools protocol), and it opens the url as given: an environment on this machine needs an address the device
reaches (an emulator reaches it at `10.0.2.2`); only the `android` project reverses a loopback port. The same
test files run: the `agent` fixture opens the app before the test, reads the accessibility tree as the numbered element
table (refs are re-read before every action, agent-device's expire with each snapshot) beside a screenshot of the screen, taps
only at a point inside the bounds of a node that agent-device does not report covered, and records an element by what a
user sees of it, as on the web: its kind (agent-device's: `button`, `text-field`, `cell`), its words (of a field its
placeholder, since a filled field reads as its text), the row before it and the row after it whose words stand once on the
screen, and which one it is where several of a kind read the same. No accessibility identifier and no path of the tree is
kept: both change under a screen that looks the same. A replay looks the row up on the screen as it is: by its kind and
words where one row has them; where several have them (the Remove of each row of a list), the one between the same two
rows, and where several stand between those two, its number among them while they are as many. Anything else is a miss in
the lookup's words (`no button reads "Add"`, `2 read "Remove", 3 when recorded, and none stands between text "Chair" and
text "Desk" as it did`), which is planned again and reviewed: with its own row gone, the lookup never takes the next row's
control, and a list whose rows changed around such a control costs that new plan. A recording an
earlier version made by candidates (the accessibility identifier, role plus label, a tree path) loads as it is, and the
run that finds its element by them once more writes it back the new way. Heals work unchanged and a recording keeps a
layer per project as for mobile web. `click` taps, `fill` types, `press
"Enter"` confirms the keyboard, `press "Escape"` dismisses it, `press "Back"` goes back, `navigate` reopens the app or opens a
deep link (a web url only on the product's hosts, by the environment's url, and those `.omniqa/approved-hosts.yaml` says `tests: true` for), `scroll` swipes once (`bottom` and `top` too); `upload` is refused and the executor is told so. On a failure a `screenshot.png` lands in the
test's `test-results` directory. `omniqa doctor` runs agent-device's doctor per device project and checks the device is
booted and the app installed; `omniqa_open` takes a device project. iOS needs a Mac with Xcode and its iOS platform
installed (`xcodebuild -downloadPlatform iOS`); Android needs the SDK with `adb` and an emulator or device; an Android
emulator on a Linux host needs KVM and is reached through `remote`. A device test launches no browser: fixtures are built
when a test destructures them. Where each platform's apps run (this machine, a host running
`agent-device proxy` such as a Linux VPS with KVM for Android emulators or a Mac mini for iOS, or a device cloud) is the
`devices` block of `omniqa.config.ts`: see [docs/devices.md](devices.md).

## Changelog maintenance (`omniqa sync`, `omniqa serve`)

The product's changes keep the knowledge base and the suites current. A change reaches OmniQA four ways:

- **a deploy**: the product's deploy pipeline starts the deploy job `omniqa init` wrote with one `curl` and no payload, the same from
  GitHub Actions (a `run: |` step with the token in its `env:`), GitLab CI (a `- |` line of the deploy job's `script:`; block scalars
  both, since a plain YAML scalar may hold neither the `curl`'s `: ` nor its quotes), a server script or a shell; the QA repository's
  host picks its form. A QA repository on GitHub (`repository_dispatch` `omniqa-deploy`):
  `curl -sS -X POST -H "Authorization: Bearer $OMNIQA_TRIGGER_TOKEN" https://api.github.com/repos/<owner>/<qa>/dispatches -d '{"event_type":"omniqa-deploy"}'`
  (`OMNIQA_TRIGGER_TOKEN`: a fine-grained token on the QA repository with Contents: read and write, kept in the secret store of what
  deploys). A QA project on GitLab (a pipeline trigger):
  `curl -sS -X POST -F "token=$OMNIQA_TRIGGER_TOKEN" -F ref=main https://gitlab.com/api/v4/projects/<owner>%2F<qa>/trigger/pipeline`
  (`OMNIQA_TRIGGER_TOKEN`: a pipeline trigger token of the QA project, Settings → CI/CD → Pipeline trigger tokens; `ref` is the QA
  repository's branch, the url its instance). The job runs `omniqa sync --suite --to "$OMNIQA_SHA" --env "$OMNIQA_ENV"`, both empty
  without a payload: the head of `changelog.branch` on the first production-tier environment (else the product's default environment),
  the whole suite there first, then the passes below. A payload names another commit or environment: GitHub
  `-d '{"event_type":"omniqa-deploy","client_payload":{"sha":"<commit>","environment":"<name>"}}'`, GitLab
  `-F "variables[OMNIQA_SHA]=<commit>" -F "variables[OMNIQA_ENV]=<name>"`. By hand: Run workflow in the Actions tab, both inputs
  optional; on GitLab New pipeline (Build → Pipelines) with a variable `OMNIQA_ENV` (and `OMNIQA_SHA` for another commit): the deploy
  job runs on a `trigger` or `pipeline` source and on a web run with one of the two variables, and the test and pages jobs skip those.
  GitHub's `concurrency` keeps one pending run, and the next sync compares from the last synced commit anyway. The setup (the secrets
  of the QA repository, the token and the `curl` on the product side, a first run) is printed by `omniqa init` and again by
  `omniqa doctor`. An `omniqa deploy` job written by 0.3.0 runs only with `OMNIQA_SHA` (its rules were
  `($CI_PIPELINE_SOURCE == "pipeline" || $CI_PIPELINE_SOURCE == "trigger") && $OMNIQA_SHA` and `$CI_PIPELINE_SOURCE == "web" && $OMNIQA_SHA`),
  so the payload-free `curl` starts a pipeline with no job: replace its two rules with the ones init writes now,
  `$CI_PIPELINE_SOURCE == "trigger" || $CI_PIPELINE_SOURCE == "pipeline"` and `$CI_PIPELINE_SOURCE == "web" && ($OMNIQA_ENV || $OMNIQA_SHA)`;
  the 0.3.0 GitHub workflow needs no change.
- **webhooks**: `omniqa serve [--port 8787] [--host 0.0.0.0]` listens on `POST /webhooks/github` (`X-Hub-Signature-256`
  over the raw body; events `push` to the configured branch, `release` `published`, `pull_request` `closed` with `merged: true`),
  `POST /webhooks/gitlab` (`X-Gitlab-Token`; `Push Hook` on the branch, `Release Hook`, `Merge Request Hook` with action `merge`) and
  `GET /healthz`. Both routes check the one secret named by `changelog.webhookSecretEnv`. A verified, accepted delivery becomes a `sync`
  job in `.omniqa/jobs.sqlite`, queued once per body (the body is what the secret signed; a delivery sent again under another id is the
  same change) and once per merge (the merged request and the push it makes on the branch name the same commit: the second
  of the two, within a quarter of an hour, is that change again), answered `202 { message: "queued …" | "already queued …", created }`; other events, a change in another repository than
  `changelog.repo` and a push to or a merge into another branch answer `202 { message: "ignored", reason }`,
  a bad signature or token `401`, a non-JSON body `400`. A body may be as large as GitHub sends one (25 MB); one over
  that is answered `413`, one that is not sent within 30 seconds `408`, and a delivery without a signature or with another
  token `401` before any of its body is read (eight bodies are read at once at most; the ninth sender is answered `503`).
  A worker runs the pipeline below for each job and persists the result, one
  job at a time (two syncs in one folder would share its work tree, its report file and its index; `--workers` is still read, and
  run as 1); a job the
  pipeline cannot run (no token, no earlier commit known) fails and its change is kept under `pendingChanges` in `.omniqa/state.json`, which
  `omniqa sync` without flags drains later.
- **polling**: `omniqa sync --poll` asks `changelog.host` for the head of `changelog.branch` on `changelog.repo`, the merge requests merged
  and the releases published since the last poll; the first poll records the head, the next ones compare `lastSeen..head` (the last
  synced commit: the marker on the remote where a sync pushed one, else `state.json`; pass 6 says which answers). What a cron or a
  CI schedule calls (`mode: "poll"`, `pollMinutes` are the schedule's hints).
- **two commits**: `omniqa sync --from <sha> [--to <sha>] [--repo <name>]` compares them on a `repos:` path of `product.yaml` through git
  on disk (no token needed; `--to` defaults to its HEAD), or on a `repos:` git url or `changelog.repo` through the host as a webhook's
  change is (`--to` defaults to the head of `changelog.branch`; the url's clone under `.omniqa/repos/` answers instead when it has both
  commits, and the knowledge pass clones or pulls it). `--to <sha>` alone (a deploy of that commit) starts from the last synced commit
  of the repository (pass 6 says where it is kept), else the commit the knowledge was built from, else it asks for `--from`; `--suite` alone (what the deploy job runs
  without a payload) takes the branch head as `--to`.

```ts
changelog: { host: "github", repo: "org/web", branch: "main" },   // PRODUCT_REPO_TOKEN reads a private product repository and SLACK_WEBHOOK_URL turns the notifications on; tokenEnv: and notify: { webhookEnv } rename them
// or host: "gitlab", repo: "group/web"; mode: "webhook", webhookSecretEnv: "GITHUB_WEBHOOK_SECRET" for omniqa serve; mode: "poll", pollMinutes: 15 for a schedule
gitHosts: { github: { tokenEnv: "GITHUB_TOKEN" } },   // this repository's pull requests; the product repository too while PRODUCT_REPO_TOKEN is not set
// notify: { webhookEnv: "TEAM_WEBHOOK" },             // renames SLACK_WEBHOOK_URL; Mattermost, Rocket.Chat and Google Chat take the same { text } body
```

Two names work by convention, so there is nothing to uncomment. `PRODUCT_REPO_TOKEN` is the default of `changelog.tokenEnv`:
wherever the product repository is read (the compare, the branch head, the merged requests and the releases through the host's API;
the clone and pull of its git url), that variable is used when it is set, else the host's token (`gitHosts.<host>.tokenEnv`, else
`<HOST>_TOKEN`; `GITHUB_TOKEN` on Actions). A public product repository needs nothing; a private one needs the one variable, in CI's
secret store and in `.env` for a sync by hand. `tokenEnv` only renames it, and a name set by an earlier version keeps working.
`SLACK_WEBHOOK_URL` is the default of `notify.webhookEnv`, and `notify` is always on: a set variable sends the one message of pass 7
below after every sync, an unset one is one line in the log when a test failed or cases were proposed (`notify: SLACK_WEBHOOK_URL is
not set; nothing sent`), nothing otherwise; `notify: { webhookEnv }` only renames it. Both names are redacted like the names the config gives.

The clone of a private product repository takes that token (`PRODUCT_REPO_TOKEN`, else the host's) through git's environment
(`GIT_CONFIG_*`, an `http.<host url>/.extraheader`, git 2.31 or later), never on a command line or on disk; a global `extraheader`
for the same host would send two Authorization headers. The host url is `gitHosts.<host>.url`, else the server of the `repos:` url
the changelog follows (a GitLab or GitHub of the product's own, whatever its name, with its port), else gitlab.com or github.com.
Public product repositories need no token. The clone and the pull ask nothing on the terminal (git's prompt off, ssh in batch mode
unless an ssh command of your own is set up): a repository that asks for a sign-in stops them at once with `<url> asks for a
sign-in: set PRODUCT_REPO_TOKEN to a token that can read it`. The team's tests (`test_repos:`) take `TEST_REPO_TOKEN` instead
where `.env` sets it, sent to their server alone and redacted like the other tokens; only commands run on a machine read
them, never CI, so it is no CI secret. An ssh url takes no token: git reads it with this machine's ssh key. A refused one is
told both ways: `<url> asks for a sign-in: give its ssh url, git@<host>:<path>.git, under test_repos: in .omniqa/product.yaml
(git reads it with this machine's ssh key), or set TEST_REPO_TOKEN in .env to a token that reads it`.

The pipeline, one line per pass on stdout and the same lines under `## Log` in the report, `.omniqa/runs/<ts>-sync.md`, whose
head is the summary of pass 6:

1. **change set**: the files with their statuses and hunks and the commits (`sync: push on org/web (abc1234..def5678): 2 commits, 3 files`).
2. **impact** (`.omniqa/runs/<ts>-impact.md`): from the changed files through the repository map (every fact carries its `path:line`),
   `xref.md`, the crawl and `tests/plan.md` to the knowledge sections, routes, pages, endpoints, cases and scheme statements the change
   touches, with a confidence per link as in `xref.md`: `exact` (the fact's line is inside a changed hunk, or the fact covers the whole
   file), `pattern` (the file changed elsewhere), `guess` (no fact cites the file: the component or handler it is named after, a listed
   component directory, a crawled route path in its hunks); files nothing reaches are listed as unmapped. `--dry-run` stops here.
3. **run**: the impacted written cases, the dev ones on the dev tier and the prod ones on a production-tier environment
   (`--env` when it is one); with `--suite`, every written case of `--env`'s tier, on `--env` (the first
   production-tier environment when none is given, else the product's default environment). One `omniqa test` run per
   environment (replay; a miss heals behind the heal reviewer's three-way verdict, on a production-tier environment only where its
   `explore` is on); each case ends as pass, healed, behaviour changed, unsure, failed or not run. The runs' model calls count in the
   sync's total, outside the budget. A run that leaves no report (no browser, a runner crash) fails the sync. A run in which a
   test failed leaves the failure page as `omniqa test` does ([the report of a failed run](#the-report-of-a-failed-run)): one line,
   `report: report/index.html`, the page of that run, before any fixer. The deploy job keeps it among its artifacts when it ends
   red (in a GitLab job the run's last line is then the address of its page in one file); where a sync fails on a dev and on a production
   environment at once the page is the last one's.
4. **knowledge**: the changed repository's map is rewritten (its overview kept, no model call); the impacted pages are crawled again as a
   guest and as each account (twenty at most, the exact ones first) and their rows in `api/endpoints.md` replaced; `xref.md` is rebuilt;
   the scheme statements the impact names are revised by the analyst behind the reviewer (three rounds; nothing when no statement cites
   the change); the index and the knowledge commit follow, every rewritten file with the new stamp. The crawl runs on `--env`, where the
   change is live, whatever that environment's `explore` says; without `--env` on the dev tier, else on the production tier.
   An impacted page that answers a 4xx (one the deploy removed, a member's page asked for as a guest) is written as what
   it answers, and the others are walked, however many share a parent. When the walk cannot be made as one of the actors
   (the site gives no answer or a 5xx at the first page, as while a deploy rolls out; an account does not sign in),
   nothing of the crawl is rewritten, since the rows and pages only that actor's walk gave would be
   replaced by what the others saw; one line says who and why (`crawl staging: not made: free (could not sign in as free (…));
   the pages and the endpoints of the last crawl stay, and the next sync crawls /account, /`) and the sync goes on. Those
   pages are owed: noted in `state.changelog.owedCrawl` and, where the sync persists, beside the marker on the remote
   (`owed.json`), and the next sync crawls them with its own (`crawl: 2 pages an earlier sync could not crawl: …`),
   whatever its change touches. The exit is 0 all the same.
5. **fix**: every case that ended failed, behaviour changed or unsure goes to the **fixer** (the `writer` role with `skills/fix-test.md`)
   on the environment it failed on, whether the impact reached it or not: with the change set (commit titles, the hunks of the mapped
   files) and the rewritten sections it decides `intended` (the affected steps are reworded to the new behaviour, the test re-run with
   explore allowed so the recording follows, and the test reviewer judges it against the case and the change, three rounds at most;
   the summary gives its reasoning under the test as **Why**: what the change did as the commits show it, a removed control called
   removed and never renamed, and which control the step uses instead),
   `regression` (the case stays red, reported with the evidence) or `unsure` (needs a human: `test.fixme` with the reasoning, status
   `needs-human`). A test the fixer cannot read (an API test, an e2e test with somebody's own lines in it) is not its to
   rewrite: this failure needs a human, no model is asked, and the case stays `written`, so the next check runs its
   test again and says the same until it passes. A production-tier environment with `explore` off gets no fixer: the case stays failed with the reason. A case on a
   route the change removed is not fixed and is proposed as `skipped`. A route counts as removed, or added, by this change when
   its row of the map is gone, or new, in a file the change touches: the map a checkout has is as old as the last sync that
   committed, and what else differs from it is an earlier change's, which that change's sync acted on. Then, whenever the impact
   names a route or a page or the map gained a route or a handler that way, one planner call (the `writer` role with `skills/test-plan.md`) **proposes cases** for the
   functionality the change added: it reads the commit titles and the hunks (the mapped files first, 24,000 characters), the routes
   and pages the change touches, the routes and handlers the map gained and where the change is live. A case is an action and the
   product's reaction, so a change of wording or looks proposes nothing, and nothing is proposed that an existing case covers, a
   skipped one included. What the change broke is reported, never planned: the call is given every test that failed on the change
   with how it ended, and a regression's behaviour (a link that now leads nowhere) is no case, a fixed test's case covers the new
   behaviour, and a test left to a human has no case yet. Each answered case is checked on its own (it cites a route the change touches or added, or an added handler
   in its title; its knowledge references exist; the plan stays valid) and a refused one is dropped with a `proposal dropped:` line
   while the others stay. The first ten are appended to `tests/plan.md` as `planned` cases, of the environment's tier when the sync
   runs on an environment that explores (a job can write them there), and the titles beyond ten are named in the report:
   `plan: 2 cases proposed for the change: cart-9 <title>, cart-10 <title>; 1 model call`, or `plan: nothing to propose (the change
   adds no functionality a case would cover); 1 model call`. Nothing is written before someone chooses.
6. **persist and report**: when the sync changed something to review (a test, a recording, a tier's `_auth.ts` or
   `tests/plan.md`), everything it changed (`.omniqa/knowledge`, `tests/`, `.omniqa/state.json`, `.omniqa/approved-hosts.yaml`, and
   `README.md` while it holds the block) goes in one commit on the branch under test, or into a pull request when the
   branch is protected, the run is scheduled or a case ran on a production-tier environment, with the summary as the
   commit's message and the request's description. What the sync itself changed counts: a test an earlier sync left changed in a work tree that stays (a
   developer's machine, `omniqa serve`), its pull request not merged yet, is no reason for another commit. A sync that
   changed none of those commits nothing and opens nothing (`omniqa persist: nothing to commit`): the state file, the
   date and the commit in the knowledge, the coverage and the README change with every sync and are no commit by
   themselves. In a work tree that stays they go along with the next commit that has a reason.

   **The summary** is what a person reads of a sync: the head of the report, a commit's message, a pull request's
   description and, on GitHub Actions, the job's own page (the job summary), whether or not a request was opened.

   ```
   ## ❌ 1 regression on prod after web `def5678`

   Take the address off the Try link · 1 commit, 1 file (`src/app/page.tsx`)

   | ✅ Passed | 🩹 Healed | ❌ Regression |
   |:-:|:-:|:-:|
   | 40 | 1 | **1** |

   ### ❌ Regression: the product is broken

   Merging this pull request does not fix it. The fix belongs in **web**: the test is unchanged and passes again once the product does.

   - `trial-1` **A guest opens the trial form and sends a request that is confirmed**
     - **Step 1**, *click the Try link in the header*: click link "Try" changed nothing on the page; when recorded it changed the page's address
     - **Why:** Commit def5678 changes the link's href from "#start" to "", and nothing else leads to the form.
   ```

   The result heads it: what is broken or waits for someone, else what was rewritten, else that the tests passed. Then the
   change and the counts (a count that is zero has no column), and each test under what happened to it, with the step in the
   test's own words, what happened in it and the fixer's reason: a regression, a test that needs a human, one still
   failing, a fixed one, a healed one, a skipped case. What passed and what did not run are folded away. `What the sync
   changed` (in a request, `What merging does`) lists the healed and rewritten tests, the tests whose earlier recordings
   the run converted, the cases set to skipped or proposed and the knowledge brought up to the commit. The last line counts the model calls and the steps a model planned on a
   production environment, and links the CI job, where the log is and, after a run that ended red, the failure page. The
   lines of the passes and the impact tables are in the report alone.

   **One pull request takes every sync of a branch until it is merged.** It comes from `omniqa/sync/<branch>/top`
   (`…/in.<folder>` for a project in a folder). While it is open:
   - A sync starts from its files: `sync: starting from <url>, which holds what earlier syncs changed: 14 files taken
     from omniqa/sync/main/top`. A test an earlier sync healed or fixed is then not healed or fixed again in a CI job's
     checkout, which has the branch's tests alone. A file the branch under test changed too since, and one changed in
     the work tree, stay as they are there; a test, a recording or the plan among them is named. A checkout that holds
     the last commit alone (a CI job's) asks the remote for more until it reaches the commit the request's branch left
     from.
   - A sync adds one commit to it, with its summary as the message, whatever the rule of the branch under test:
     `omniqa persist: added <sha> to <url> (from omniqa/sync/main/top into main)`. The description shows the latest
     summary under the proposed tests: a choice that is open takes the new proposals with its ticks kept, one already
     made stays as its outcome. The title becomes `sync: test updates for <branch>`.
   - What a sync refreshed in the knowledge (a page crawled again, a statement of the scheme revised) or added to
     `.omniqa/approved-hosts.yaml` is added to it too, though the sync changed no test. Neither opens a request by itself: with
     none open, a CI job's checkout is gone with the job, and the knowledge is refreshed again when a later change
     touches it, or by `omniqa knowledge build`.

   Once the request is merged or closed, the next sync that needs one starts that branch over.

   The last synced commit moves all the same. A persisting sync that finished pushes it to a marker on the remote: a ref
   that is neither a branch nor a tag, `refs/omniqa/synced/<branch>/top` for a project at the root of its repository and
   `refs/omniqa/synced/<branch>/in.<folder>` for one in a folder (`qa/web` is `in.qa.web`), one small commit holding
   `synced.json`, the commit per product repository (a `--to` given as a tag or a branch is kept as the commit it names).
   A sync that is not given `--from` reads it where the project
   pushes, and for each repository the later of the marker and this checkout's `state.changelog` answers (a sync made
   here without `--persist` moves the state file alone, for its own repository): a pull request nobody merged yet does
   not make the next deploy compare the same commits again. A branch that was never synced has no marker: its first
   sync starts from the marker of the remote's default branch (the branch it was cut from; the state file it inherited
   is as old as the last sync that committed), and its own first marker takes over what that one holds. While a sync's pull request waits, the marker also holds the commit the branch's tests were last
   synced at (`waiting.json`, beside `synced.json`). Where a sync could not start from the request's files (it was closed
   without a merge, or a test was left as it is here), a test that fails then is judged by the changes since that commit,
   and the sync says so (`fix: this checkout's tests were last synced at <sha> (an earlier sync's pull request is not
   merged here): …`), so a change an earlier sync already followed is not called a regression. That note goes when a
   sync commits on the branch, when a sync's commit is merged (the branch's `state.json` then names it), or when the
   whole suite passes on the branch as it is committed. Where nothing waits, the fixer reads the sync's own commits,
   however old the commit in the branch's `state.json` is. A sync its budget stopped leaves the marker where it was.
   A poll that persists (`omniqa sync --poll`, in CI) and finds nothing to sync moves the marker to the head it found:
   a job's checkout is thrown away, and with the state file alone every scheduled poll was the first one.
   - A remote that answers and does not take such a ref (a rule against refs that are no branch and no tag): one line
     (`last synced: the marker was not pushed (…): .omniqa/state.json holds the commit, as before`), and a sync that had
     nothing to commit then commits what it changed, or opens the pull request, as every sync did before the marker: the
     last synced commit travels in the state file.
   - Nowhere to keep a marker (a checkout on no branch, a project without a remote), or a remote that was not reached:
     one line (`last synced: the marker was not pushed (…); the next sync here starts from what .omniqa/state.json
     says`) and nothing more.
   - A marker that is there and cannot be read (the remote does not answer, or refuses): a sync that persists stops with
     git's reason, since it would do an earlier sync's work again and then replace what it could not read. A sync that
     does not persist starts from `state.json` and says so.
   - A marker that names a commit the product repository does not have stops the sync, with the way out in the error:
     `git push origin :<ref>` removes the marker, and the next sync starts from `state.json`.

   `state.changelog` records `lastSeen` per repository (and in `seenAt` when each was noted) and each sync's counts (the `runCalls` of the test runs when
   they made a model call; with `suite: true`, the `environment`); `omniqa status` shows the last sync (`suite on prod;` for a `--suite` run,
   `N model calls of B, M model calls in the test runs`); the QA agent reads it (`read_sync`) and runs one on request (`run_sync`).
   When the sync proposed cases, the pull request's description starts with them, above the summary, and the commit message keeps
   the summary alone, which lists them ([Proposed tests](#proposed-tests)).
7. **notify**, when `SLACK_WEBHOOK_URL` (`notify.webhookEnv`) is set: one `{ text }` post to the url in that variable once
   the sync has ended, however it ended, in Slack's markup, which Mattermost and Google Chat read too:

   ```
   ❌ *1 regression on prod* after web `def5678`
   • `auth-1`  @auth
   ✅ 40 passed · 🔧 2 fixed · 💡 1 proposed · <…|Report> · <…|Pull request>
   ```

   The first line is the result, as the summary heads it. Then each test that needs someone, by its id and its tags, ten
   at most, each kind under its word when there are several (`*Regression*`, `*Needs a human*`, `*Still failing*`); where
   every failed test was rewritten, those tests. Never a step or a reason: they are a click away. Where nothing failed,
   the tests a heal changed are the ones named (`🩹 *1 test healed on prod* after web …`, since their recordings wait in a
   request for a look), else the proposal heads it (`💡 *2 tests proposed* after web …`), and a sync in which every
   test passed is one line and the links (`✅ *41 tests passed on prod* after web …`). The last line counts the rest and links the CI job (`Report`: its log, its summary, its artifacts) and
   the pull request; without a request, proposed tests end it with the command that writes them (`omniqa write --case
   cart-9,cart-10`). A budget stop adds a line (`⚠️ Stopped early: …`). Nothing when persisting failed: the job fails instead.

**Exit status.** `omniqa sync` exits 1 when a case ended as a regression, or still fails where no fixer could look (a
production environment with `explore` off), with one last line that names them (`omniqa sync: failed: 1 regression
(auth-1)`): the deploy job is red when the deploy broke something, whether or not a channel is set up. That comes after
every pass, the commit or pull request included. A case that was healed, fixed or handed to a human as a `test.fixme` is a
change to the tests and exits 0. A budget stop and a pass that could not run exit 1 as before.

The message is redacted like the transcripts. Every sync that ran posts one, a clean pass included: a channel that hears only of
failures cannot tell a deploy that passed from a job that never ran. A dry run and a poll that found no change post nothing. An
unset variable is one line on stderr where a test failed or cases were proposed (`notify: SLACK_WEBHOOK_URL is not set; nothing
sent`); a channel that is down is one line on stdout (`notify: not sent: …`) and never fails the sync.

Every model call goes through a budget (`--budget N`, default 150): the sync stops cleanly with the finished passes kept and says so.
The test runs are outside the budget: the deploy job's suite costs no model call while its recordings hold, two to four per e2e test on agentic runs;
`omniqa serve` jobs run their impacted cases before the knowledge update too.

The listener runs in Docker too: `.omniqa/serve/compose.yaml`, which `omniqa init` writes, runs `omniqa serve` on the image
each release publishes, the project's folder mounted, and publishes port 8787 where the project has a `changelog`
([in Docker](#in-docker)):

```bash
docker compose -f .omniqa/serve/compose.yaml up -d
```

### Proposed tests

A sync that proposed cases opens its pull request with the choice, above the summary:

```
## Proposed tests

This change added functionality no test covers. Untick what you do not want, then tick the last box: the chosen tests are written into this pull request, the others are declined and not proposed again.

- [x] `cart-9` A member applies a coupon at checkout and sees the discounted total (changes data on production)
- [x] `cart-10` A member sees an error under the coupon field for a code that does not exist
- [ ] **Write the selected tests**
```

`(changes data on <environment>)` marks a mutating case on a production-tier environment. Ticking the last box is the submit on
GitHub: a person's edit of the description starts `.github/workflows/omniqa-write.yml` (the job's own rewrite of it, made with
`GITHUB_TOKEN`, starts nothing), which runs for pull requests from an `omniqa/` branch of the repository only. GitLab starts no
pipeline on an edited description, so the list has no last box there and the submit is the play button of the manual job `omniqa
write selected` in the merge request's pipeline. Either job runs `omniqa write --selected` on the request's branch:

1. it finds the open pull or merge request of the branch under test through the git host and reads the section;
2. the unticked cases become `skipped` in `tests/plan.md` (a skipped case is kept across re-plans and never proposed again);
3. the ticked cases that are still `planned` go to the writer exactly as `omniqa write --case <ids> --env <env>` sends them, on the
   environment the section names (`--env` overrides it): the same budget, session, first run and reviewer;
4. the tests, recordings, plan and coverage land in one commit on that branch, never in a second pull request, also after a case
   was written on a production environment: the branch is a pull request already;
5. the section is replaced by what became of each case: `written: tests/prod/e2e/cart.e2e.ts, passed on production`, `needs a human:
   <reason>` (the test is there as `test.fixme`, or there is none where the writer ended without one), `not written: <reason>; it stays planned (omniqa write --case cart-9)`, or
   `declined`.

It exits 0 once the description says so and 1 when the request cannot be read or updated, the push fails, the budget stopped
the writer or a chosen case failed (what was written is committed, and the section names the cases that were not). A section that is done, or a last box
that is not ticked, writes nothing; `--dry-run` prints what would be written and declined; the selection flags (`--case`,
`--suite`, `--priority`, `--tier`, `--type`) and `--no-persist` are refused. By hand it runs on a checked-out pull request branch
with the host's token set. Merging without choosing leaves the proposals in `tests/plan.md` as planned cases and writes nothing.

Where the choice cannot be made in place, the list is plain (a box nothing reads would be a false promise) and its sentence says
what to do instead:

- **no job yet** (a project set up before this job existed): `omniqa init --jobs` adds it, the workflow with the secrets the
  deploy workflow passes or the manual job appended to `.omniqa/ci/gitlab-ci.yml`, and changes no other file; `omniqa doctor`
  names the missing job. Until then `omniqa write --case <ids> --env <env>` writes the cases;
- **an environment that does not explore** (a production environment with `explore: false`): no job can walk a flow there, so
  the cases keep the planner's tiers and `omniqa write --case <ids>` writes them where the dev environment is reachable;
- **a sync that commits on its branch** (no pull request): the cases are planned, a `proposed:` line of the log names the
  command, and the channel's line ends with it.

## MCP

`omniqa mcp` serves the CLI's powers to an IDE agent over the Model Context Protocol (revision 2025-11-25: newline-delimited
JSON-RPC 2.0 on stdin and stdout, logs on stderr, no network listener). `omniqa init` writes Claude Code's project config, `.mcp.json`:

```json
{ "mcpServers": { "omniqa": { "command": "omniqa", "args": ["mcp"] } } }
```

The editor starts the `omniqa` on its PATH, the one a terminal there runs. A project set up by an OmniQA from npm has
`"command": "npx", "args": ["omniqa", "mcp"]` in that file: `omniqa init --force` writes the line above in its place, and
so does an edit by hand. Cursor reads the same shape from `.cursor/mcp.json`; any client that launches a stdio server works. The tools, each the CLI command
of the same name run from the project directory (`omniqa.config.ts`, `.omniqa/product.yaml`, `.env`):

| Tool | Does |
|---|---|
| `omniqa_product` | name, environments with url, tier and flags (`read-only` when `mutations` is off), projects, roles, account names and field names (never values) |
| `omniqa_search` | hits from the knowledge index (`query`, `limit`), rebuilt first as `omniqa test` does |
| `omniqa_status` | `omniqa status` as text |
| `omniqa_plan` | `tests/plan.md` with its counts and approval state |
| `omniqa_plan_review` | the plan review page in the browser: returns its url; Apply writes the selection in the background while this server runs |
| `omniqa_coverage` | `omniqa coverage` as text (`feature`, `tier`): the tree, the uncovered list, the counts; read-only |
| `omniqa_write` | `omniqa write` (`suite`, `case`, `priority`, `tier`, `type`, `env`, `project`, `budget`, `dryRun`, `persist`): the writer's summary |
| `omniqa_scheme` | `.omniqa/knowledge/scheme.md` with its state line (approved, draft or needs a human, and the knowledge commit) |
| `omniqa_sync` | the last sync's report (`index` for an earlier one): read-only; `omniqa sync` itself runs from the shell or a schedule |
| `omniqa_ask` | `omniqa ask` (`question`): the answer, the tools it used and the model calls; the transcript lands under `.omniqa/runs/` |
| `omniqa_test` | `omniqa test` with the JSON reporter: passed / failed / skipped, each failure's first error line, the heal lines (`project`, `env`, `files`, `heal`, `allowExplore`; `files` takes test files and directories under the test directory, never a flag) |
| `omniqa_generate` | `omniqa generate` from the crawl, a markdown spec file or a scenario (`fromCrawl`, `ticket`, `scenario`, `project`, `env`, `maxTests`, `force`, `allowExplore`): the written files and the dropped titles |
| `omniqa_crawl` | `omniqa crawl` (`env`, `maxPages`): page counts and the changed-pages summary |
| `omniqa_open`, `omniqa_login`, `omniqa_do`, `omniqa_assert`, `omniqa_snapshot`, `omniqa_close` | author a test through OmniQA's own executor: `open` (env, project, account, title) starts one browser context on the environment, `login` (account) signs it in after a step, where a visitor answers a notice before signing in ([a visitor's sign-in](#a-visitors-sign-in)), `do` and `assert` run `agent.do` / `agent.assert` and return the recorded actions or the evidence (`assert` with a `timeout` in milliseconds waits that long at most, while the page shows that the result is still being made, returns what appeared in place of a quote, and the spec's line keeps the `timeout`), `snapshot` shows the element table and the text, `close` returns the spec and its recording entries; saved under `tests/` and `tests/__recordings__/`, the first `omniqa test` run replays them with zero model calls |

The browser tools honour the environment's `explore` flag, `deny` list and `mutations` switch exactly as tests do: on an explore-off
environment a step without a recording is refused, not planned; on a read-only one a mutating step is refused before it is performed.
Long results are cut with a marker; a failure comes back as a tool error carrying the message's first line.

Security notes: the server is meant for local use over stdio by the IDE that launched it. It has the same powers as the CLI in that
directory: it reads `.env` and drives browsers, as the CLI would. It opens no port and never prints a secret. Requests are handled one
at a time, and `omniqa_test`, `omniqa_generate`, `omniqa_crawl`, an `omniqa_ask` that runs tests and an `omniqa_assert` given a long `timeout` run for minutes: raise the client's
tool timeout (Claude Code: `MCP_TOOL_TIMEOUT`, in ms) if it gives up first.
