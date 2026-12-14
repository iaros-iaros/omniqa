# Dependency policy

Runtime dependencies are an allowlist. Adding one requires a row below naming
the stdlib or vendoring alternative that was rejected and why. Dev
dependencies are free as long as they never ship to users.

## Runtime allowlist

| Package | Used by | Why not stdlib or vendored |
|---|---|---|
| `@anthropic-ai/sdk` | `@omniqa/core` | Structured outputs (`output_config.format`), effort and caching lag behind in compat shims; the official SDK tracks them. OpenAI-compatible servers are reached with global `fetch`, no second SDK. |
| `yaml` | `@omniqa/core` | `product.yaml` is edited by humans and the agent, so TS or JSON would hurt one of them. The test accounts are set into its text with every comment kept (`parseDocument`; the models read the comments), which Bun's own YAML parser, answering plain values, cannot do. |
| `agent-device` (pinned `0.21.28`) | `@omniqa/device` | Drives iOS simulators and devices through XCTest, Android through ADB plus a snapshot helper, macOS through a local helper and Linux through AT-SPI, behind one accessibility-tree snapshot with refs, sessions with device claims, a remote proxy and device clouds. ADB and idb by hand: `uiautomator dump` and idb's accessibility output differ per platform and need a snapshot helper, gesture plumbing and an XCTest runner built and signed per Xcode; that work is this package. Appium: a server, a driver per platform, WebDriver sessions and a client SDK for what one typed client does here. Maestro: YAML flows with its own runner and no snapshot API an executor could read; agent-device exports Maestro YAML if a team ever wants it. Pinned exact because 0.21.x moves weekly; the fake-client suite in `packages/device/test` turns an upgrade into adapter failures, not flaky tests. |

## Vendored files

Copied once with their license header, listed in `NOTICE`, never installed
from npm: the jev-ultrafast `snapshot.js` port and, from morluto/rea
(MIT), `packages/web/src/vendor/sourcemap-envelope.ts`: the two functions
that strip a source map's `)]}'` transport prefix and flatten an indexed map
into its leaves, so `crawl/scripts.md` can list the original sources of an
exposed map. Nothing else of rea is copied: its analyzers rest on zod, Babel and
a CDP attach model outside the allowlist. The ideas it lent, re-implemented here
with no code copied: every finding carries evidence and states its limitations
(`path:line` facts, the pages and actors a runtime row was seen with, a
`Limitations` section the reviewer checks, caps reported as `skipped`); header
values and bodies are never retained, only header presence, content type and
size; route and endpoint candidates name their detector and the cross-reference
grades each match `exact`, `pattern` or `guess`; missing coverage is unknown,
not absence; a script inventory lists an exposed map's original sources, never
their content; static and runtime facts stay distinct and `xref.md` is its own
graded inference; the login flow is the ordered window of requests between the
form submit and the first authenticated page.

pixelmatch 7.1.0 (ISC), `packages/web/src/vendor/pixelmatch/`, unmodified: the pixel comparison of visual tests
(`packages/web/src/visual/compare.ts`). Bun has no image comparison, and its anti-aliasing detection is what the visual
gates' thresholds were measured with; from npm it would be a runtime dependency for one file of 270 lines.
From microsoft/playwright v1.64.1 (Apache-2.0, carrying its Puppeteer credit), by `scripts/vendor-playwright.mjs` with
every header kept and the changes listed in `NOTICE`: the in-page role, accessible-name, visibility and text code
(`packages/browser/src/injected`), Chromium's switch list, the US keyboard layout, the macOS editing commands, the
device descriptors, and for the Firefox tier Puppeteer's WebDriver key values and Firefox profile prefs as Playwright carries
them (`packages/browser/src/vendor`); the CSS content tokenizer is OmniQA's own 60 lines, not Playwright's
968. Five parts of the driver are ports rather than copies, credited in their headers and in `NOTICE`: the keyboard and
mouse (`packages/browser/src/input.ts`, from Playwright's `input.ts` and `crInput.ts`), the element helpers of
`packages/browser/src/injected/query.js` (from `injectedScript.ts`: retarget, element states, fill, select, focus, the aria
line), the actionability code of `packages/browser/src/injected/actionability.js` (from `injectedScript.ts`: states with
stability, the hit-target check and its interceptor, the call log's element preview), the
network manager's alignment of Chrome's extra-info events (`packages/browser/src/network.ts`, from `crNetworkManager.ts`) and
the Firefox driver (`packages/browser/src/bidi`, from `bidiFirefox.ts`, `bidiBrowser.ts`, `bidiPage.ts`, `bidiExecutionContext.ts`,
`bidiInput.ts` and `bidiNetworkManager.ts`: the launch, the user contexts, the realms, the input actions, the request chain).

The Public Suffix List (publicsuffix.org, MPL 2.0) is vendored as data, `packages/web/src/vendor/publicSuffixList.json`,
by `scripts/vendor-psl.mjs`: `hostPatterns` (`packages/web/src/hosts.ts`) reads from it where a product's registrable
domain starts, which decides which hosts are the product's own, the ones a test's steps may open. A package (`tldts`,
`psl`) would carry the same list with code OmniQA does not need; the lookup is fifteen lines. Run the script again to
take a newer list.

## Built from Rust

`packages/web/image/image.wasm` is OmniQA's own code and no dependency: the three loops over the pixels of the visual
tests' resize (`packages/web/image/src/lib.rs`, no crates), built to WebAssembly by `scripts/build-image.sh` with the Rust
compiler that folder's `rust-toolchain.toml` pins, committed and shipped as it is, where
`packages/web/src/image.ts` loads it. The resize was half or more of what a changed page costs OmniQA itself, and its loops
run seven to eight times as fast there as they did in TypeScript (five times on a grey copy), with the same bytes. Nobody
who uses OmniQA needs Rust, and neither does `bun run check`: only a change to that source does, and CI builds the file again
and fails when the committed one is not what comes out (the same bytes on macOS and Linux, on ARM and x86-64). A native
addon would be a binary to build and publish for every platform, and `sharp` a runtime dependency that brings its own;
WebAssembly runs wherever Bun does. The compiled file holds code of Rust's core library, which `NOTICE` names.

## Downloaded at install time

`omniqa install` downloads the Chrome for Testing build `packages/browser/browsers.json` pins from Google's published
endpoint into `~/.cache/omniqa/browsers` (`OMNIQA_BROWSERS_PATH`): the browser users run, versioned by Google, bumped here
on purpose per release. It is not an npm dependency. `omniqa install firefox` does the same for the Firefox release the file
pins, from Mozilla's archive (`archive.mozilla.org/pub/firefox/releases`: the dmg on macOS, the tar.xz on Linux, unpacked
by `hdiutil` and `tar`), for the optional Firefox tier; stock Firefox speaks WebDriver BiDi, so nothing else is needed. `devtools-protocol` (BSD-3) is a type-only dev dependency of
`@omniqa/browser`, pinned to the revision of that Chrome; nothing of it ships.

## In a release's download

A release's archive for a platform (`scripts/build-release.sh`) holds what OmniQA runs on, so a machine needs nothing
installed first: the Bun that `packageManager` names in `package.json`, the file of Bun's own release on GitHub for that
platform, checked against the sums in `scripts/bun.sha256` (four lines of that release's `SHASUMS256.txt`, to take again
with a new Bun), and the packages of the allowlist above with the ones they depend on, at the versions of `bun.lock`
(`bun install --production --frozen-lockfile`). No dev dependency is in it, and no script of a dependency runs in its
build. `NOTICE` names what the archive holds of others.

## Everything else is stdlib

`node:http` for `serve`'s change webhooks, `node:sqlite` for the knowledge
index and the job queue, `node:crypto` for webhook signatures, global `fetch`
for the git-host adapters, global `fetch` again for the `api` fixture's request client
(`packages/browser/src/api.ts`: a cookie jar and redirects on top of it), `node:readline` for prompts and `node:readline/promises`
for the `omniqa chat` REPL, `node:util` `parseArgs`
for the CLI, `node:test` for the tool's own tests (run by `bun test`), `node:readline` and
`node:child_process` for `omniqa mcp`: the Model Context Protocol (revision
2025-11-25) is newline-delimited JSON-RPC 2.0 over stdio, about 150 lines by
hand, so `@modelcontextprotocol/sdk` was not added; the long-running tools run
the CLI as a child so its output never reaches the protocol stream.
