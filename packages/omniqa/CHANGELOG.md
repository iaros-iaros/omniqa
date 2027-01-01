# omniqa

## 0.46.0

### Minor Changes

- 783bd30: `omniqa test <file> --grep <test> --rerecord <step>` plans one step of one test from its words and records what it did, with no reviewer asked: the answer to a failure that says `needs human review`, which now prints the command under the test.
- cd465d5: `omniqa write` calls a steps function where a case's flow goes through its steps: the writer is shown the functions of `tests/steps/`, its session runs one in a single call, replayed from the function's recording with no model asked, and the test has `await agent.steps.<name>();` as one step. The fixer reads a test that has such a call and keeps it.
- 0ee34ea: Steps files: steps that several tests share are written once, as a function in a file of `tests/steps/`, and a test calls it as `await agent.steps.addToCart();`, with nothing imported. A function's steps are recorded once for every test that calls it, so the first test plans them and the others replay them, and a heal of one is the heal of all. A run names such a step by its function (`step 2 of addToCart`), and `--rerecord addToCart:2` records it anew.

### Patch Changes

- afc039c: `omniqa write` shows the writer and the reviewer of a case the approved tests of the case's group (the written tests of its tag), each with its steps: the writer words a step that does what one of theirs does as they word it, and the reviewer sends no step back for those words.
- 430399f: A case that needs a human is marked written by the `omniqa test` run on your machine in which its test passes, no longer a `test.fixme`: `tests/plan.md` and `omniqa status` say so, and the run's summary has a line for it.
- daf46e7: On a test's first run, a result of the run before that stands below the screen proves no new one. An assert that waits holds each look of the verifier against the words the page showed before the step, and a page's table and text are its screen's: on a phone, a gallery with the clip of the run before begins below the screen when the step's button is pressed and stands on it a moment later, so the look that took that clip for the new one passed, and its quote was recorded as the proof. What the page showed before the step is now all it said, scrolled away or not, when the step acts and at each look since; a block that came where the verifier points is still the result, whatever the page says elsewhere. A replay of recorded words goes by the screen, as before.
- @omniqa/browser@0.46.0
  - @omniqa/core@0.46.0
  - @omniqa/device@0.46.0
  - @omniqa/github@0.46.0
  - @omniqa/gitlab@0.46.0
  - @omniqa/web@0.46.0

## 0.45.17

### Patch Changes

- 0fce6ef: A changed test that is run on a further device alone says whose run moves its recordings. A step put into a test by hand, or taken out of it, leaves the steps after it at other places than their recordings, and the run of the first project moves them for every device. A run of another device alone (`omniqa test --project mobile`) found nothing at those steps' places and gave no reason: with `--max-calls 0` it stopped at `the model call limit of 0 was reached`, and with exploring on a model planned each of those steps again. Such a run now says it: `its words are recorded as step 2 on desktop, whose run moves that recording to this place: where the test was changed by hand, run it on desktop first`, as a note under the test where a model plans the step, in the step's failure where exploring is off, and in the line of a run at its call limit.
- 4f51f1c: An assert's quote that differs from the page only by white space is found. A page's text has a space wherever two pieces of its markup meet, also inside what a user reads as one word: a price written as `$399` and `.99` is `$399 .99` there and `$399.99` in the screenshot. A verifier that found such a claim to hold quoted the price as it reads, so the run said `nothing recorded for step 15 … the page says "Lifetime $999.99 $399.99 once" neither in its text nor in its table` and every later run asked the model. Such a quote is now recorded, alone and as a part of several, and a replay finds it with no model, also on a device whose page writes the words in one piece.
- @omniqa/browser@0.45.17
  - @omniqa/core@0.45.17
  - @omniqa/device@0.45.17
  - @omniqa/github@0.45.17
  - @omniqa/gitlab@0.45.17
  - @omniqa/web@0.45.17

## 0.45.16

### Patch Changes

- c9195e1: A test changed by hand keeps its recordings. A recording is kept under its step's place in the test and the step's words, so a step put into a test, taken out of it or moved left every step after it without its recording: with exploring off the test failed there, and with it on a model planned each of those steps again. The run now finds such a step's words where they were recorded, moves that recording to the step's place and the ones behind it as far, and says so under the test (`moved step 3 ("add the lamp to the cart") on desktop: it was recorded as step 2, and the 4 recordings after it moved with it; no model was asked`). A step that was put in is still planned, as any new step is, and the recording of a step that was taken out stays in the file.
- @omniqa/browser@0.45.16
  - @omniqa/core@0.45.16
  - @omniqa/device@0.45.16
  - @omniqa/github@0.45.16
  - @omniqa/gitlab@0.45.16
  - @omniqa/web@0.45.16

## 0.45.15

### Patch Changes

- e3deb81: A step no longer clicks on behind a dialog its own click has closed. After each action the model that does a step is asked what comes next, with the page as it is then; it is now also told what the action took off the screen and put on it: the rows and the words that went and that came, and whether the element it acted on went with them. Told only that the screen had changed, it took a list of the page behind a closed picker for the picker's own and clicked that one's first item too. On a test's first run nobody reads such a click, and it broke the step after it.
- @omniqa/browser@0.45.15
  - @omniqa/core@0.45.15
  - @omniqa/device@0.45.15
  - @omniqa/github@0.45.15
  - @omniqa/gitlab@0.45.15
  - @omniqa/web@0.45.15

## 0.45.14

### Patch Changes

- 16179ee: An assert that waits no longer passes on an earlier result that stood on the page before its step. Where the model that checks it quotes only words the page showed before the step, and nothing new came where it points, that look counts as no result, and the model is told which words stood there before it looks again. A test's first run on a page that keeps earlier results (a gallery, a chat) had passed on the result of the run before and recorded its words as the proof.
- @omniqa/browser@0.45.14
  - @omniqa/core@0.45.14
  - @omniqa/device@0.45.14
  - @omniqa/github@0.45.14
  - @omniqa/gitlab@0.45.14
  - @omniqa/web@0.45.14

## 0.45.13

### Patch Changes

- 32f8545: Five faults a real product's chat and checkout showed in `omniqa write`: an assert with a `timeout` records that a picture appeared also where the page shows it inside a control (a thumbnail in a button that opens it) and it was there by the time the assert first looked; a walk's steps stay recorded for `write_test` where the writer opened a session again after it (the test was written with no step recorded, and its first run asked the model at every one); a screenshot taken while the page goes elsewhere is taken again, where the driver's word for it ended the test; a quote the verifier put together from several places of the page is recorded as its parts, where nothing was recorded and every run asked the model; and what a failed step quotes of an element that lies over another is cut before an address's query, where a frame's address with its session's token was kept in `.omniqa/state.json`.
- 60cf632: Three more faults of `omniqa write` from the same real product: a walked step keeps its recording where the test has it at another place than the walk (after an assert the walk tried in other words first, or after a step only a later round walked; every step from there on was written unrecorded, and its first run asked the model at each), and the reviewer of a new test is told what the case's earlier rounds sent back (one round sent back two clicks that changed nothing, the next asked for those clicks, and the case's calls were spent). A reviewer that sends a test back names every step that must change in that one answer (one named the same fault at one step in round 1 and at another in round 2, and the third round ran out).
- @omniqa/browser@0.45.13
  - @omniqa/core@0.45.13
  - @omniqa/device@0.45.13
  - @omniqa/github@0.45.13
  - @omniqa/gitlab@0.45.13
  - @omniqa/web@0.45.13

## 0.45.12

### Patch Changes

- 610e3f5: Five faults a real product's wizard showed in `omniqa write`: a writer that says it is done in the middle of its walk is told so once and goes on; an element that takes no pointer events itself (a switch's selected option) is clicked where it stands, as a user's click would land; a replay waits for a button the page has not enabled yet; what the driver says of a recorded action it could not do names its step; and a quote the page says nowhere (a field's hint, read off the picture) is not recorded, which the writer is told at the step.
- @omniqa/browser@0.45.12
  - @omniqa/core@0.45.12
  - @omniqa/device@0.45.12
  - @omniqa/github@0.45.12
  - @omniqa/gitlab@0.45.12
  - @omniqa/web@0.45.12

## 0.45.11

### Patch Changes

- 1222e98: An assert with a `timeout` whose claim counts its results (`four new pictures appeared in the gallery`) records that so many came (`appeared: 4 × img picture`), and a later run waits for all of them with no model call. Until now the verifier was told to name no place for a result that is in more than one, so nothing was recorded, the writer ended such a case without a test and every run asked the model.
- a320b17: `omniqa write` tells a test's reviewer which steps the first run could not repeat as the session had recorded them minutes before: a `do` planned again with what its replay missed, an `assert` verified again with its evidence as it was and as it is. Such a step asks a model on later runs too, and the reviewer saw only `passed, 16 model calls`: it now asks for a wording that repeats (a place alone where a list grows, a claim that names only the words that stay), so a test is approved once it runs from its recording. A device whose runs never replay is told nothing of it.
- @omniqa/browser@0.45.11
  - @omniqa/core@0.45.11
  - @omniqa/device@0.45.11
  - @omniqa/github@0.45.11
  - @omniqa/gitlab@0.45.11
  - @omniqa/web@0.45.11

## 0.45.10

### Patch Changes

- 1122893: `omniqa write` stopped by its budget, or by a provider out of credit or out of reach, keeps the last draft the reviewer judged: a `test.fixme` under the reviewer's feedback, with its recording, for the next run to go on from. Before, the rounds that were paid for were thrown away, and the log said the case was stopped before its review. A written case named again by `--case` keeps its approved test, as before.
- @omniqa/browser@0.45.10
  - @omniqa/core@0.45.10
  - @omniqa/device@0.45.10
  - @omniqa/github@0.45.10
  - @omniqa/gitlab@0.45.10
  - @omniqa/web@0.45.10

## 0.45.9

### Patch Changes

- 713c31d: A step that the writer's session walked by opening an address says so at once. `write_test` refuses a test with such a step, and said so only once the whole flow was walked: on a flow with a generated video that was a full walk paid for, and a video made, for a test that could not be written from it.
- @omniqa/browser@0.45.9
  - @omniqa/core@0.45.9
  - @omniqa/device@0.45.9
  - @omniqa/github@0.45.9
  - @omniqa/gitlab@0.45.9
  - @omniqa/web@0.45.9

## 0.45.8

### Patch Changes

- 8018692: A sign-in that the writer's session is refused under a notice leaves the session on the page it was on, and says where the notice is answered. The refused sign-in had opened the login page and left the session there; where a product shows its notice over the login page alone (a guest's other pages show none), the writer answered the notice there and wrote a test that looked for it on its opening page, where it never is: three rounds, each first run failing at the notice's step. The refusal now names the way for such a product: the test opens the login page, answers the notice there and signs in.
- @omniqa/browser@0.45.8
  - @omniqa/core@0.45.8
  - @omniqa/device@0.45.8
  - @omniqa/github@0.45.8
  - @omniqa/gitlab@0.45.8
  - @omniqa/web@0.45.8

## 0.45.7

### Patch Changes

- 22e6143: A scroll moves the pane in the middle of the screen on a page that holds its own scroll still (an app's shell: a chat's messages over its box, a dialog's text). The wheel was turned where the last click had left the pointer, on the send button under a chat's messages, and moved nothing; and the executor was told `nothing more to scroll` of such a page, or `can scroll down` of one that is a few pixels taller than a screen it cannot move on. A step that scrolled a chat up cost five to eight model calls and recorded scrolls that did nothing.
- @omniqa/browser@0.45.7
  - @omniqa/core@0.45.7
  - @omniqa/device@0.45.7
  - @omniqa/github@0.45.7
  - @omniqa/gitlab@0.45.7
  - @omniqa/web@0.45.7

## 0.45.6

### Patch Changes

- 78ea3fd: The first click into a frame of another site (a payment provider's field, an embedded sign-in) lands every time: one the browser gave to the page around a frame that had only just come is made again, where it ended the step as `its input is held`.
- 343db77: A test keeps the time it gave itself (`test.setTimeout`) after a wait that is not its time, and its model calls are on its line when its teardown failed; a run at its call limit says which step asked for the call; a first run of `omniqa write` stays within the run's budget, a stopped case's calls are said by who asked, and a first run leaves no heal note in the project's memory.
- a62281c: On a phone, a page with one row wider than the screen no longer breaks its test. Chrome lays such a page out in a viewport larger than the screen (as large as the screen shows of the page zoomed out all the way) and shows the screen's part of it, so a bar at the bottom of that viewport is below the screen until the screen moves there. A click on it was never made: the driver asked the page what is at the element's point on the screen, the page answered for its own viewport, a hundred pixels higher, and the click ended as `intercepts pointer events`. A step the model planned fared no better, since the table listed the controls the screenshot did not show and every point it read off the screenshot was looked up in the wrong place. The hit test now asks the page in its own viewport, the table holds what the screen shows with each row's place on it, a point read off the screenshot is looked up where the screen is, and a scroll or a replayed action moves the screen as a user's does.
- abafed7: One bad answer of a model no longer ends a test. An answer that came without content (an HTTP 200 from the provider with nothing in its message) ended the run it came in, and a writer's round with it: three first runs in a week on a real product. A call to an OpenAI-compatible API now asks again as after a 429, 2 s and 4 s apart and three tries in all, and what the empty answers cost is counted with the call. A step of a test whose model answered what it cannot use (cut off at the output limit at twice the room too, not JSON, not what the schema asks for) puts the same request once more; a second such answer fails the step as before. And a quote in which the verifier left words out (`Order 1042 … is on its way`, `[...]`) is matched by the words on both sides of the ellipsis: such a quote was on no page, so a replay found its recording stale and a first run paid the verifier again.
- @omniqa/browser@0.45.6
  - @omniqa/core@0.45.6
  - @omniqa/device@0.45.6
  - @omniqa/github@0.45.6
  - @omniqa/gitlab@0.45.6
  - @omniqa/web@0.45.6

## 0.45.5

### Patch Changes

- 3237401: A button without words is told by its icon alone, no longer by the background it is drawn on. A recording kept a digest of such a button's picture that counted its CSS background, and a product draws a button on another gradient under the pointer, where a replay's last click leaves it: a chat's send button was one picture when its first message was sent and another at the next. The device that recorded the step still found it by the controls beside it; a phone that did the step as the desktop had recorded it has other controls there and missed (`no button without words shows its picture`), a model planned the step and pressed the call button beside it. The picture is now what the control draws: the shapes of an svg, an icon font's glyph, a picture's file, and of a control that draws nothing itself the picture file of its background, by its name whatever serves it. A gradient is no picture, and a picture written into the page (`data:`) is told by all of it. A recording says which digest it keeps: `bare.picture` is this version's, and `bare.icon`, which 0.45.4 and earlier wrote, is still found as those versions found it, until its step is recorded again.
- @omniqa/browser@0.45.5
  - @omniqa/core@0.45.5
  - @omniqa/device@0.45.5
  - @omniqa/github@0.45.5
  - @omniqa/gitlab@0.45.5
  - @omniqa/web@0.45.5

## 0.45.4

### Patch Changes

- deaffc6: A replayed test typed a chat's next message right after `signUp()`, which loads the page again at its own address. The page put another message box in the place of its first a tenth of a second later, at about the moment the replay typed: a message that went into the first box was gone, the send button with it, and the step was planned by a model. A replay gave a page the time to come up only at another address than its last action began on. The first action after `signUp()`, `logIn()`, `admin()` or a step of `mail` now waits for the page as well: until its first requests are answered and nothing new has come on its screen for half a second, `missTimeout` at most. How much moved on the page before such a step says nothing of the page after it: an action recorded once the page had finished is not held back by it, and a step that is planned notes nothing of it.
- @omniqa/browser@0.45.4
  - @omniqa/core@0.45.4
  - @omniqa/device@0.45.4
  - @omniqa/github@0.45.4
  - @omniqa/gitlab@0.45.4
  - @omniqa/web@0.45.4

## 0.45.3

### Patch Changes

- 0d317a2: A replayed test wrote a chat's next message a second after the last one, while the reply to that one was still being written. A product that takes no Enter meanwhile kept the message in its box, the step passed on what the reply changed on the page, and the test failed steps later on a result that never came. A step that is planned now notes of an action that the page had finished what it was doing (more moved on it after an earlier action than before, typing dots or a loader, and no more did by then), and a replay waits before such an action until no more moves on the page than before, three minutes at most; a page that has not finished by then is acted on all the same, with a `note` under the test. An action without the note is done at once, as it was: a test gets its notes when it is written again or a step of it heals.
- @omniqa/browser@0.45.3
  - @omniqa/core@0.45.3
  - @omniqa/device@0.45.3
  - @omniqa/github@0.45.3
  - @omniqa/gitlab@0.45.3
  - @omniqa/web@0.45.3

## 0.45.2

### Patch Changes

- b19c4f9: A replayed test acted on a page the moment it opened, before the page was done opening. A layer that comes with the page's data and goes at any click (a hint over a chat) was closed by the first click of the person, or of the walk, that recorded the test; on a replay it came after that click and lay over the next step's button until the click ran out of time (`… intercepts pointer events`). Before its first action on a page that has just opened (after `page.goto`, after a click that leads to another address) a replay now waits until the page's first requests are answered and nothing new has come on its screen for half a second, `missTimeout` (5 s) at most: half a second on a page that stands still, no model call, and no change to a test or a recording.
- @omniqa/browser@0.45.2
  - @omniqa/core@0.45.2
  - @omniqa/device@0.45.2
  - @omniqa/github@0.45.2
  - @omniqa/gitlab@0.45.2
  - @omniqa/web@0.45.2

## 0.45.1

### Patch Changes

- 8f4314b: `omniqa write` could not write a new-account case on an environment whose API requests go out by OmniQA's own client (`api.mode: request`, the default off production) for a product that takes a sign-up from its own pages alone: the trial sign-up of `write_signup` was sent by that client, with no `Origin`, and refused (`403 … Invalid origin`), although a test's `signUp()` and a session make theirs through a page. The trial now goes through a page too, whatever the mode. Its line lists the cookies of that page, the one of its visit among them (`cookies visited, user`).
- @omniqa/browser@0.45.1
  - @omniqa/core@0.45.1
  - @omniqa/device@0.45.1
  - @omniqa/github@0.45.1
  - @omniqa/gitlab@0.45.1
  - @omniqa/web@0.45.1

## 0.45.0

### Minor Changes

- adc0453: A notice every visitor answers (cookies, an age to confirm) is now a step of the test, as a visitor answers it, and no longer something to seed away. `omniqa write` makes it the test's first step, before the sign-in: its session opens as a guest, answers the notice in a `do` step, and signs in or signs up after it (the writer's new `login` and `sign_up` tools; `omniqa_login` in an MCP session). A sign-in of a test or a session stops at a login form something lies over, where it used to type under it: `could not log in as free: the login form is covered by div "We use cookies…": a visitor answers that before signing in, so it is a step of the test before the login`. A test that calls `logIn` under such a notice fails with that line until the step is added (`await agent.do("accept the cookie notice")` before the `logIn`), or the case is written again with `omniqa write --case <id>`. The writer's session is refused a sign-up at open while a layer lies over the whole page. `cookies:` and `localStorage:` of an environment stay for what no step can count on: a switch of the product, a news or promo modal that only shows now and then. A crawl signs in as it did.

### Patch Changes

- @omniqa/browser@0.45.0
  - @omniqa/core@0.45.0
  - @omniqa/device@0.45.0
  - @omniqa/github@0.45.0
  - @omniqa/gitlab@0.45.0
  - @omniqa/web@0.45.0

## 0.44.1

### Patch Changes

- c12c177: An assert that waits (`agent.assert(…, { timeout })`) no longer records a quote that the page showed while its result was still awaited: a replay passes on a quote the moment the page says it, so a heading that came with the click passed every later run 50 ms after it, with nothing made yet. Where the page that waited has as many blocks as the one with the result (a card for each picture to come, a line in the reply's place that says it is being written), the proof now also says which of the page's words are gone, the ones the verifier named of the page's work while it waited, without their numbers: `appeared: 1 × img picture, 2 before; gone: "Generating image"`. A replay waits for the block and for those words to go, with no model call. Where nothing proves the result that way, nothing is recorded and the run says so under the test (`nothing recorded for step 4 …`): every run asks the model until the claim names what the page shows only once the result is there. A quote of that kind which an earlier version recorded is replayed as it is: delete the step's entry in the recording file to have it proven again.
- @omniqa/browser@0.44.1
  - @omniqa/core@0.44.1
  - @omniqa/device@0.44.1
  - @omniqa/github@0.44.1
  - @omniqa/gitlab@0.44.1
  - @omniqa/web@0.44.1

## 0.44.0

### Minor Changes

- 40ccc4e: An assert that waits (`agent.assert(…, { timeout })`) records the block of its result by what a user sees of it, and nothing of the page's markup: `appeared: 1 × div words left; gone: moving` where it was `appeared: 1 × div.reply; gone: div.typing`. A block's kind is its tag, whether it shows words or a picture, the side it sits on and whether something in it keeps moving; a class name or a test id, which the next rework of a page renames and a build may generate anew, is no part of it. The block is the one at the verifier's point that came since the step, and its number is one more than any page had that stood still before the result came, so a row that came with the sent message is not taken for the reply. A new test's first run has the verifier look once at the page on which the recorded blocks have come (one model call for each such assert): a replay is faster than the walk that recorded them, and may see a page the walk never saw. A result that was there the moment its step was done is recorded by its words, a click that opens a page on which the result already is among them. A recording made by an earlier version is waited for as before and stays as it is until its assert is verified again.

### Patch Changes

- b3c06a3: A step that names a place on the only item of its list (`open the last message` on a day with one message) is no longer kept counted from the start where the executor says so, which a later run on a list of two answered by opening the first of them with nothing said. An only item is its list's first and its last, so one that was said to count from the start now keeps both counts, as the last item of several does: it replays while it is the only one, and is planned again the first time the list has more. That plan settles it as it settles any place that keeps both counts: the item it acts on is the first or the last, the reviewer is told which, and the healed recording keeps that end alone. The price is that plan and its heal for `open the first project` recorded on an account with one project, once. An only item that the executor said to count from the end is kept from the end as before, and a recording made by an earlier version keeps the count it has.
- @omniqa/browser@0.44.0
  - @omniqa/core@0.44.0
  - @omniqa/device@0.44.0
  - @omniqa/github@0.44.0
  - @omniqa/gitlab@0.44.0
  - @omniqa/web@0.44.0

## 0.43.1

### Patch Changes

- c1171c8: A step that names a place from the end of its list (`open the second to last message`) is no longer kept counted from the start where the executor says so by mistake, which a later run on a longer or shorter list answered by opening another item with nothing said. One end alone is now kept only where the other could not be meant: of the first item said to count from the start, and of any other said to count from the end. Every other place in a list of two or more keeps both counts, as the last item did: it replays while its list is as long as it was, and is planned again the first time it is longer or shorter. That plan settles it: the item it acts on stands at one of the two counts, the reviewer is told at which, and the healed recording keeps that end alone, so the step replays with no model asked after that. An answer that is asked a second time in one step and names the other end changes nothing of this. The reviewer is also told so of a place in a list of cards that have a heading each, and under a heading that says how many its list holds (`Messages (3)`, then `Messages (4)`): of both it was told that the element stood nowhere the recorded one had. A recording made by an earlier version keeps the count it has.
- @omniqa/browser@0.43.1
  - @omniqa/core@0.43.1
  - @omniqa/device@0.43.1
  - @omniqa/github@0.43.1
  - @omniqa/gitlab@0.43.1
  - @omniqa/web@0.43.1

## 0.43.0

### Minor Changes

- 8892059: A step whose words name a place (`open the first project`, `click the last message`) is recorded by that place and replays on whatever stands there on the day of the run, with no model asked: the last message is the fifth of five where the fourth of four was recorded, and the newest is the first or the last, wherever the newest stand. Where the executor says of the last item of several that its place counts from the start, it may be the fourth or the last that is meant: it is replayed while the list is as long as it was, and planned again once the two are different items. A place is counted as a user counts: in the order the items are drawn in (the last message of a chat drawn from the bottom up is the one at the bottom), among the items the page marks as a list before the blocks inside one of them (a project's name and its owner are no list of two), and only in a list of the kind it was recorded in (the two links an empty page offers where the projects stood are no list of projects: the step is planned again). A heading that says how many its list holds is the same heading under another number (`Messages (3)`, then `Messages (4)`). One project is a list of one where the page marks it as an item of a list (an `li`, a row of a table's body, `role="listitem"`, a `role="row"` of a table or a grid), so `open the first project` recorded on one project opens the first of two later; a lone card of plain `div`s is no list of one, and a card that holds one link in a list of its own is counted in that list, not among the cards. The executor says with each action whether the step names its element by a place, counted from the start or from the end of its list, or by anything else, in one more field of the answer it already gives, and its word is followed only where the step does not say what the element reads: `open the project "Apollo"` finds Apollo wherever a list moves it. A replay by place takes an element once it has stood there for half a second, since a page may still be filling its list, and looks again where the page takes that one away before the action is done; under a `deny` list the very element it is about to act on is judged first, by its words and its address. One of many controls without words that look the same, which a recording keeps by its item of its list, is now found only while that list has as many items as it had: where the step does not name a place, a list that grew or shrank is planned again and never answered with the control of another item.

### Patch Changes

- 8892059: A replayed fill, choice or upload is done on the field that is on the page: where the page put a new field in its place in the moment before the action, the text was typed into whatever had the focus, a choice or a file went to the field that was gone, and the action passed. The new field is now looked for and gets it.
- 5a56b1d: A replayed untick whose box the page takes away with it (a thing leaves the list of what is done) passes: it looked for the box until the action's time was up and failed, though the untick was done.
- @omniqa/browser@0.43.0
  - @omniqa/core@0.43.0
  - @omniqa/device@0.43.0
  - @omniqa/github@0.43.0
  - @omniqa/gitlab@0.43.0
  - @omniqa/web@0.43.0

## 0.42.4

### Patch Changes

- 3fdb54a: Rows of the element table that read the same say where they are. Every button without words is a row `button | button`, and nothing the executor read said which of them is the icon it sees in the screenshot: it worked that out from the order of the rows, and on a real product's chat its answer was cut off at the output limit before it had acted at all. Each such row now ends with the centre of its element in the screenshot's pixels (`e24 | button | button | at 566, 557`), on the web through the iframes that lead to the element and on a native app from the node's bounds; a row that reads like no other says no place, as before. Measured with a real project's executor model, whole steps on a button without words on a made-up chat and a made-up list: 32 of 32 right with no point refused and 121 tokens of reasoning before the first answer, where a refused point that names its row had 30 of 32 right and 1,615 tokens, and 0.42.2 26 of 32. On that product's chat none of 10 steps on a thumbs-up was cut off, where 2 of 5 were; 9 pressed it and 1 pressed the speaker beside it. A click the executor answers with a value (the place it read off its row, a word of the step) no longer keeps that value in the recording. Not changed: a step whose words fit two replies of a chat, where which reply is meant is the model's to settle, and how a recorded action on such a button is worded for the executor (`item 1 of its list`), which it can take for the first button.
- 4f5a45e: A step that is planned again is shown a recorded control without words with no item of a list: `click button without words after "…" (in main)`, where it read `(item 1 of its list, in main)`. That list is a block of the page, which no screenshot shows, and the speaker and the thumbs-up under a chat's reply are each kept as item 1 of one. An executor that read it pressed the speaker in a step that names the thumbs-up in 4 steps of 76, each time because the line said item 1; it no longer argues about the line (38 of 71 answers did), and reasons a median of 145 tokens before its first answer where it took 239. It does not make the executor read a small picture better: without the line 38 of 40 such steps were right, as 46 of 48 with it, and the step that still went wrong took the speaker's picture for a thumbs-up. The reviewer reads the line as it was.
- @omniqa/browser@0.42.4
  - @omniqa/core@0.42.4
  - @omniqa/device@0.42.4
  - @omniqa/github@0.42.4
  - @omniqa/gitlab@0.42.4
  - @omniqa/web@0.42.4

## 0.42.3

### Patch Changes

- 49d73dd: A refused point names the row of the table it is on. Buttons without words all read `button | button` in the element table, so an executor that sees the icon it means has to guess which row that is. Pointing at the right icon under another row's name, it was told `the topmost element there is svg`, took the icon for something over its own button and moved its point around it until its answer was cut off or the step's budget ran out. On the web the line now reads `point (567, 557) is not on e23 "button": it is on e24 "button"`, and the executor answers that row at the same point. Measured with a real project's executor model on a made-up chat and a made-up list, whole steps on a button without words where the page stands as the step says: 5 steps of 32 were not done before, with 1.9 refused points a step, and 1 of 32 now, with 0.8 (0.3 where the provider reasoned at all). Not changed: the reasoning a model spends before its first answer on which of those rows is the icon it sees, which on a real product's chat still ran into the output limit in 2 steps of 5; a step whose words fit two replies of a chat, where which reply is meant is still the model's to settle; and a native app's refusal, which names the element there by its kind and its words as before.
- @omniqa/browser@0.42.3
  - @omniqa/core@0.42.3
  - @omniqa/device@0.42.3
  - @omniqa/github@0.42.3
  - @omniqa/gitlab@0.42.3
  - @omniqa/web@0.42.3

## 0.42.2

### Patch Changes

- 47573ad: The reviewer of a healed step is told whether two controls without words show the same picture. Where a step was planned again and acted on a control without words that stands where the recorded one stood, the reviewer read only that neither has words: under each reply of a chat a speaker and a thumbs-up are the same place as far as a recording keeps it, and a click on the speaker was healed as test rot for a step that names the thumbs-up, in 6 tries of 15 on a made-up chat. The line now says `neither has words, and both show the same picture`, or `and the two show different pictures`, and that click was healed in none of 15, while the right button under the text the step says healed in 14 of 15 (13 before). Asked a real product's own request again, the reviewer healed the click on the speaker in 4 tries of 5 before and in none of 5 now, and the right button in 5 of 5 both times. A replay's miss by the texts around such a control now counts the ones `without words that show its picture`. Where no digest of a picture is kept of one of the two (a button drawn by its style alone, a native app's row), nothing is said of pictures, as before; and a picture a build redrew or renamed is another picture, so its step then asks for a human where it may have healed.
- @omniqa/browser@0.42.2
  - @omniqa/core@0.42.2
  - @omniqa/device@0.42.2
  - @omniqa/github@0.42.2
  - @omniqa/gitlab@0.42.2
  - @omniqa/web@0.42.2

## 0.42.1

### Patch Changes

- 0bf3229: An assert with a `timeout` whose proof is a quote no longer passes on words that were on the page before its step. Since 0.39.0 a replay asked only whether the page shows the recorded words: a chat that keeps the reply of the run before showed them at once, so the test passed within a moment of the click, and it passed where the product never answered. Words the page showed before the step and shows still when the assert begins now prove nothing on that run: the verifier looks where a model may be asked (`explore`, `--heal`), and where none may the test fails as stale (`evidence "…" was on the page before the step, which proves no result`). A verifier that is asked on such a run is told which words stood there before the step: asked whether "the assistant answered the question", a model took the reply of the run before for the answer. Words that go with the step and come back with its result (a line that says `Saved` again) are waited for as before, and so is a quote of which one line is new. The price: a product that answers in the words of the run before is no longer passed by those words, so such an assert costs a look of the model on every run, or needs a claim about what the page says only once the result is there. What counts as shown is what was in view, so an earlier result that the step scrolls into view still passes for the new one; a native app and an assert that follows a fixture go by the words alone, as before.
- @omniqa/browser@0.42.1
  - @omniqa/core@0.42.1
  - @omniqa/device@0.42.1
  - @omniqa/github@0.42.1
  - @omniqa/gitlab@0.42.1
  - @omniqa/web@0.42.1

## 0.42.0

### Minor Changes

- e28afa9: On the web, a step that says its row ("Remove the Chair from the cart") no longer replays on another row's control. In a list whose rows stand side by side with no block around each (`Lamp $10 [Remove]  Chair $10 [Remove]`), of a control that stands before its words, and of a button without words in every row, a replay goes by the control's number among those alike, and 0.41.0 took whatever stood at that number: with the rows in another order, or another row in the Chair's place, it removed another product and asked no model. A recording now keeps the texts around such a control that its step's words cover ("Chair"), and the control at its number is taken only while one of them stands around it and none around another of those alike; else the step is planned again by its own words. The texts check and find nothing: no replay takes a control that 0.41.0 would not have taken, and a new first row plans the step again as before. The price is one planned step where the number and the text disagree though a user would see the same row: the row has another name now, or a status that the step says ("the M that is in stock") is another row's too. Where a row has lost its control and a new row follows it, that row's control is still taken, as before. A step that says no such text ("copy the last answer"), and one that 0.41.0 recorded, is replayed as before.
  
  Two controls that read the same and are one role by two kinds of element (a `<button>` and an `<a role="button">`, both "Add") are each kept as the only one of its kind, as a replay looks for them. 0.41.0 recorded such a control as one of two and looked for it as the only one: outside a list its replay never found it, and the step was planned again on every run.

### Patch Changes

- @omniqa/browser@0.42.0
  - @omniqa/core@0.42.0
  - @omniqa/device@0.42.0
  - @omniqa/github@0.42.0
  - @omniqa/gitlab@0.42.0
  - @omniqa/web@0.42.0

## 0.41.0

### Minor Changes

- 8d965db: On the web, a recorded step keeps its element by what a user sees of it: its role, its words, the words beside it where others read the same, the heading it stands under, its place in a list. No css selector, no test id, no id and no class name is recorded any more, so a wrapper more around a button, other class names, a new banner above it or rows in another order no longer break a replay or cost a heal. A control without words is kept by the picture it shows and by the named controls beside it; one of many that show the same picture, by its place in its list. A replay that does not find its element says why in those terms (`no button reads "Pay now"`, `3 read "Remove", one when recorded`), and the reviewer of a heal is told where a control under new words stands where the recorded one stood. Recordings an earlier version made load as they are: the first run that replays a step finds its element once more by the recorded locators and writes the step back the new way, with no model asked (`converted  steps 1 to 4` under the test, committed as `test: convert 3 recordings` where a run persists).
- f365d26: `omniqa init` no longer asks for a test id attribute and has no `--test-id`, and the map `omniqa ingest` writes of a repository has no "Test ids" section: a recorded step keeps no test id. A map already written keeps its section until its repository's commit moves. `testIdAttribute` in `omniqa.config.ts` is still read where a project has it.
- a948dca: A native app's recorded step keeps its element by what a user sees of it, as a web step does: its kind, its words, the rows beside it whose words stand once on the screen, and which one it is where several read the same. No accessibility identifier and no path of the accessibility tree is recorded. One of several that read the same (the Remove of each row of a list) is found between the same two rows or not at all: where the tree path took the next row's control once a row was gone or the list was in another order, the step is now planned again. A recording an earlier version made loads as it is and is written back the new way by the run that finds its element once more, with no model asked.

### Patch Changes

- @omniqa/browser@0.41.0
  - @omniqa/core@0.41.0
  - @omniqa/device@0.41.0
  - @omniqa/github@0.41.0
  - @omniqa/gitlab@0.41.0
  - @omniqa/web@0.41.0

## 0.40.2

### Patch Changes

- b88421b: On the web, a step that is planned again although it has a recording (its replay missed, a run without replay, a test's first run on a further device) keeps to the recorded element where that element reads something else today: the model is told which element of the page the recording leads to now, and the step ends once the recorded actions are done there. Before, in a list that had got a new first item, it could take the neighbour that has the old words, think until its answer was cut off, or click on after the step was done. A heal of a control renamed where it was costs one model call less. And a step that is planned again goes by its own words where they describe another element than its recording does: `open the first project`, recorded when another project was first, opens the one that is first today, where it opened the recorded one.
- @omniqa/browser@0.40.2
  - @omniqa/core@0.40.2
  - @omniqa/device@0.40.2
  - @omniqa/github@0.40.2
  - @omniqa/gitlab@0.40.2
  - @omniqa/web@0.40.2

## 0.40.1

### Patch Changes

- 1edd56c: What a model takes to answer is no longer a test's time. A test's clock (`--timeout`, two minutes) stands still while a model is asked and goes on with what was left of it, so a first run that has to plan a step again, or a test of a `noReplay` group, is not ended by slow answers: the time measures what the product and the browser take. A model that never answers still ends the test (one call is off the clock for as long as the test's own timeout at the most), and the error then says that a model had not answered.
- @omniqa/browser@0.40.1
  - @omniqa/core@0.40.1
  - @omniqa/device@0.40.1
  - @omniqa/github@0.40.1
  - @omniqa/gitlab@0.40.1
  - @omniqa/web@0.40.1

## 0.40.0

### Minor Changes

- b89c5ef: Fixes for the first run of the tests `omniqa write` writes, from a real product's runs. A page that is still working is waited for, three minutes at most, and a control the page has disabled is a row of the executor's table marked `disabled`, which no step clicks. A test's first run on a further device does each step as the first device recorded it and records its own actions where those do not fit there; a step that is planned again is shown how it was recorded. An assert with a `timeout` stops waiting once nothing on the page is being made, and what it records is that its result came (how many blocks of which kind appeared beside how many, which left), never the words of a chat's reply or a generated picture: a later run waits for the same without a model. The writer's cap of 160 model calls is a round's, so a case gets three rounds and 480 calls at most. Replay is the default: an environment with no `replay` line, and a device its line does not name, replay their recordings where they ran through the models before, `omniqa init` writes `replay: true` for each device, and a line a project has keeps its meaning. An environment's new `noReplay: ["@chat"]` names the groups of tests the models walk on every run, whatever `replay` says. The planner gives a case one tag, its group; a plan or a test with several still loads. The coverage says why a case needs a human, and a test that ends at its time says which step it was in, on which device and how many model calls into it.

### Patch Changes

- @omniqa/browser@0.40.0
  - @omniqa/core@0.40.0
  - @omniqa/device@0.40.0
  - @omniqa/github@0.40.0
  - @omniqa/gitlab@0.40.0
  - @omniqa/web@0.40.0

## 0.39.0

### Minor Changes

- 3683dbe: `omniqa write` gets through the pages of a real product. A step the product does not take no longer ends a case: the writer reads why it failed and what the step did on the page, and goes on; a writer that then ends without a test leaves that step in the case's reason. A control drawn as a plain element with the hand cursor is a `clickable` row of the executor's table, and a recording replays it. An assert can wait for a result the product is still making: `await agent.assert("the picture is shown", { timeout: 180_000 })`. A letter's link is opened by the test's page itself, through its trackers, and must end on the product. A step that clicks a button once no longer clicks the button of the same name on the page it led to, and an executor's answer cut off at the output limit is asked for once more with twice the room.

### Patch Changes

- @omniqa/browser@0.39.0
  - @omniqa/core@0.39.0
  - @omniqa/device@0.39.0
  - @omniqa/github@0.39.0
  - @omniqa/gitlab@0.39.0
  - @omniqa/web@0.39.0

## 0.38.0

### Minor Changes

- d985c08: An e2e test can have the product's admin act between a user's steps: `await admin("add subscription", { tier: "pro" })` runs an action of the project's `.omniqa/admin.ts` through the admin API, on the account the test signed up, and `logIn(member)` signs that account in again. The writer walks and writes these steps, the planner plans the flows an action allows, and where the team's tests have an admin helper the plan stage offers to port it to `.omniqa/admin.ts`, a draft to read before a test runs it.

### Patch Changes

- 870ea96: On GitHub, the plan stage writes OmniQA's own workflows again when a variable reached the project after `omniqa init` (a test account's, the mailbox's), so their jobs read it: each job gets the `NAME: ${{ secrets.NAME }}` line, and the one step left is the secret under Settings → Secrets and variables → Actions. A workflow changed since OmniQA wrote it is left as it is, with the lines to paste.
- @omniqa/browser@0.38.0
  - @omniqa/core@0.38.0
  - @omniqa/device@0.38.0
  - @omniqa/github@0.38.0
  - @omniqa/gitlab@0.38.0
  - @omniqa/web@0.38.0

## 0.37.0

### Minor Changes

- 1ce8fa0: A mailbox names its service. `mailbox:` in `.omniqa/product.yaml` takes `service: mailpit`, `mailhog`, `mailosaur` or `mailtrap`, each with the keys the service's own pages name (Mailosaur's server and API key, Mailtrap's inbox and API token), and `service: custom` reads any other service through `.omniqa/mailbox.ts`, a file of yours that returns a test's letters. A line without `service` is Mailpit's, as 0.36.0 wrote it. Where your team's tests read one of the four, the plan stage offers the same mailbox; for another, it prints the two steps that read it.

### Patch Changes

- @omniqa/browser@0.37.0
  - @omniqa/core@0.37.0
  - @omniqa/device@0.37.0
  - @omniqa/github@0.37.0
  - @omniqa/gitlab@0.37.0
  - @omniqa/web@0.37.0

## 0.36.1

### Patch Changes

- 1ce1c4a: `omniqa plan` no longer stops with "knowledge file crawl/… does not exist" after the knowledge build was run again with test accounts: the build then keeps a guest's pages in `crawl/guest/`, and a case the plan cited from the guest's crawl now cites the page where it is. The read of your team's tests sees the names of the variables a secret is built from (`` `${requireEnv('MAILPIT_USER')}:${requireEnv('MAILPIT_PASS')}` ``), so the mailbox the plan stage offers carries its sign-in. A secret the team's tests write inside a template string's `${…}`, or in a template inside another, is no longer shown to the model.
- @omniqa/browser@0.36.1
  - @omniqa/core@0.36.1
  - @omniqa/device@0.36.1
  - @omniqa/github@0.36.1
  - @omniqa/gitlab@0.36.1
  - @omniqa/web@0.36.1

## 0.36.0

### Minor Changes

- 9674254: Tests read their letters. `mailbox:` in `.omniqa/product.yaml` names a Mailpit server: each test gets an address of its own, `signUp` signs up at it, and the `mail` fixture waits for a letter, checks what it says, opens its link or types its code. The writer walks these steps in its session, and the planner plans the flows a letter proves (confirming an address, a code sign-in, a reset link) instead of leaving them out. Where your team's tests read Mailpit, the plan stage offers the same mailbox and writes its variables' names into `product.yaml` and `.env.example`.

### Patch Changes

- @omniqa/browser@0.36.0
  - @omniqa/core@0.36.0
  - @omniqa/device@0.36.0
  - @omniqa/github@0.36.0
  - @omniqa/gitlab@0.36.0
  - @omniqa/web@0.36.0

## 0.35.2

### Patch Changes

- 554a32c: Your team's tests in a repository the product's token cannot read no longer stop `omniqa init` after the crawls with a line that asks for the wrong token. `TEST_REPO_TOKEN` in `.env` reads them over https. At the question "Tests you already have", an https url that asks for a sign-in is offered as its ssh url, which git reads with this machine's ssh key, or kept with `TEST_REPO_TOKEN` in the To do. Every repository to clone is reached before the crawls, so one that is refused stops the plan stage at once and names both ways.
- @omniqa/browser@0.35.2
  - @omniqa/core@0.35.2
  - @omniqa/device@0.35.2
  - @omniqa/github@0.35.2
  - @omniqa/gitlab@0.35.2
  - @omniqa/web@0.35.2

## 0.35.1

### Patch Changes

- 708a4c1: The read of your team's tests in `omniqa init` and `omniqa plan` no longer loses what it found: the model is shown the exact form of its report, has 24 calls with the report due while 4 are left so that a refused report is sent again, and a search pattern with a backslash (`signUp\(`) is no longer refused. An account no test signs in as is not offered, and when the read writes nothing the groundwork's row says why and the accounts step says the suite was not read whole.
- @omniqa/browser@0.35.1
  - @omniqa/core@0.35.1
  - @omniqa/device@0.35.1
  - @omniqa/github@0.35.1
  - @omniqa/gitlab@0.35.1
  - @omniqa/web@0.35.1

## 0.35.0

### Minor Changes

- b6ac18e: `omniqa init` reads the tests your team already has (`test_repos:`) whole, not only their titles, and offers the accounts they sign in with: who signs in is written as the suite writes it, the password stays a variable of `.env`, and an account the tests use on some environments only gets `environments: [prod]` in `.omniqa/test-accounts.yaml`, so OmniQA plans, crawls and signs in as it there alone. A flow that deletes an account is planned on a new account the test makes, as the team's tests do it; no password reaches the model.

### Patch Changes

- @omniqa/browser@0.35.0
  - @omniqa/core@0.35.0
  - @omniqa/device@0.35.0
  - @omniqa/github@0.35.0
  - @omniqa/gitlab@0.35.0
  - @omniqa/web@0.35.0

## 0.34.0

### Minor Changes

- c4babc4: `omniqa update` updates OmniQA to the newest release: it says so when yours is the newest, and otherwise runs that release's installer on the folder your OmniQA is installed in, as the install line does.

### Patch Changes

- @omniqa/browser@0.34.0
  - @omniqa/core@0.34.0
  - @omniqa/device@0.34.0
  - @omniqa/github@0.34.0
  - @omniqa/gitlab@0.34.0
  - @omniqa/web@0.34.0

## 0.33.0

### Minor Changes

- ec585e1: `omniqa init` asks for the tests your team already has ("Tests you already have (separate repo)", `test_repos:` in `.omniqa/product.yaml`): the plan stage reads their titles, nothing installed or run, and the planner makes each flow they check a case, past the plan's usual 12 suites of 8 cases where need be (a long plan is written in parts). A documentation url OmniQA cannot read (a sign-in page, a page with no text) is said as you type it, and the plan stage's row says it was not read instead of counting it as a file; a page whose text only a browser draws is read through the pinned Chrome. A link in a note is said not to be opened.

### Patch Changes

- 8ca5fed: `omniqa init`, the knowledge build and `omniqa sync` no longer hang on a private product repository on a GitLab or GitHub server of its own: the product token goes to the server of the repository's url in `repos:` (it went to gitlab.com or github.com unless `gitHosts.<host>.url` was set), and a repository that asks for a sign-in stops the clone at once with a line naming the variable to set, where git used to wait for a username on the terminal until Ctrl-C.
- @omniqa/browser@0.33.0
  - @omniqa/core@0.33.0
  - @omniqa/device@0.33.0
  - @omniqa/github@0.33.0
  - @omniqa/gitlab@0.33.0
  - @omniqa/web@0.33.0

## 0.32.1

### Patch Changes

- 2824a06: The visual judge that `omniqa init` and `omniqa add visual` write runs on `~deepseek/deepseek-flash-latest`, the newest model of DeepSeek's Flash line, as the prober already did, in place of the `deepseek/deepseek-v4.1-flash-1017` snapshot; its hosts and its fallback to Kimi stay. A project made before keeps the models its `omniqa.config.ts` names.
- 06a63d0: Through OpenRouter, `omniqa init` suggests `~deepseek/deepseek-flash-latest` for the executor, OpenRouter's name for the newest model of DeepSeek's Flash line, in place of the `deepseek/deepseek-v4.1-flash-1017` snapshot: a new Flash release answers each step and assert without an update of OmniQA. A project made before keeps the model its `omniqa.config.ts` names.
- @omniqa/browser@0.32.1
  - @omniqa/core@0.32.1
  - @omniqa/device@0.32.1
  - @omniqa/github@0.32.1
  - @omniqa/gitlab@0.32.1
  - @omniqa/web@0.32.1

## 0.32.0

### Minor Changes

- d59bd39: In CI a tier's e2e tests run as a job for each group of tests, so a long suite is many short jobs and not one that runs out of time. A test's group is its first tag (`@auth`, `@paywall`; `untagged` where it carries none). `omniqa test dev e2e --groups` lists the groups and `--group @auth` runs one. The CI files `omniqa init` writes have an `e2e groups` job that lists them and an `e2e` job that runs once for each, named as the group is: a matrix on GitHub, and on GitLab a pipeline of the groups' jobs, each running what the new `.omniqa/ci/<tier>-e2e.yml` says. A failed group's page and artifact carry its name (`omniqa-dev-e2e-auth-report.html`, `omniqa-dev-e2e-auth-results`). A group's job commits what it healed with the refreshed coverage, and in CI a push the branch refuses because another job's went first is made again on top of it, the coverage written again there. Where the branch takes no push, the groups of one run share one pull request (`test: heals of the dev e2e tests`, from `omniqa/heals-dev-e2e-<run>`): the first group that healed opens it and each other adds its commit and its rows to the description. `tests/coverage.md` keeps a result it shows for a test where that is newer than the one this checkout's state knows, so the groups' jobs, which write the file one after another, do not undo each other's. A project that has its CI files keeps its one `e2e` job until `omniqa init --force` writes them again.
- da5f3ce: A failed GitLab job has its report's page in one file, as a GitHub job has. In a GitLab job `omniqa test` and the deploy job's `omniqa sync` also write each kind's page as one file that carries its pictures (`report/omniqa-dev-e2e-report.html`), in the `report` folder the job keeps, and the last line of a failed run is the page's address among the job's artifacts (`…/-/jobs/<job>/artifacts/file/report/omniqa-dev-e2e-report.html`). Where GitLab Pages serve job artifacts the address shows the page in the browser; elsewhere GitLab offers the file as a download. The CI files a project has need no change.
- 8a6fa48: `omniqa init` asks a project on GitLab the tags of its runners (`--runner-tags team_runner,docker` with `--yes`; none by default) and writes them as `tags:` on every job a runner takes. On a GitLab whose runners take no job without a tag, the jobs init wrote waited and never started. `omniqa init --force` asks a project that has its CI files, and writes them again.

### Patch Changes

- 220892f: On GitLab a push to a branch of OmniQA's own (`omniqa/…`) starts no pipeline. GitLab counts every file of a new branch as changed, so the branch a run pushed its heals to ran the tests again, and with a merge request shared by a run's groups it ran them on the first group's commit, where the others healed a second time. An existing project gets the rule with `omniqa init --force`.
- bbb5f3f: The pull request of a run that healed says what was healed and why in a table, a row for each healed step: the test, the step by its number and its words, and the reviewer's reason, cut past 160 characters. The lines of the replay and the action as it was and as it is are no longer in the description: the changed files show them, and the commit's message keeps them. A group's name is written as code, since `@auth` as text is a mention on GitHub and GitLab and would notify whoever carries the name; the same holds for an at sign in a sync's summary.
- eb4b554: A project on a GitLab of its own is asked on that GitLab. Its merge requests and the product's changes were asked of gitlab.com, with the project's token, unless `omniqa.config.ts` named the address (`gitHosts.gitlab.url`). Now a GitLab job asks its own server, and outside a job OmniQA asks the host of the project's remote, or of the product's `repos:` url, where its name says GitLab. The address the config gives still stands.
- d1263e9: A GitLab job whose push is refused while `GITLAB_TOKEN` is not set in the job says so. GitLab's own refusal ("Access denied … the password was incorrect") reads as a wrong token, where a variable marked Protected only did not reach a branch that is not protected.
- 47b5656: `omniqa init`, the head of a tier's GitLab file and the install guide say which token `GITLAB_TOKEN` is on gitlab.com's Free plan, which has no project access tokens: a personal access token with the `api` and `write_repository` scopes. The deploy setup's steps say where it is made there, under `GITLAB_TOKEN` and under a GitLab product's read token.
- 052060e: On GitLab a merge request asked right after the push of its branch is asked again where GitLab does not know the branch yet. GitLab answers a push before the branch is there for its API, and refused the merge request of a heal or a sync in that moment ("source_branch does not exist"), with the branch pushed and the run failed.
- 5e2a1fa: A GitLab job's push signs in with `GITLAB_TOKEN` on every runner. A runner that rewrites the urls of its server into the job token's (GitLab Runner 19 does, through the git config it includes) sent the push of a heal, a sync or the tests `omniqa write` wrote with the job token, and GitLab refused it: "You are not allowed to push code to this project". The push url of the CI files `omniqa init` writes now names its own user, which that rewrite leaves alone. A project that has its CI files gets the lines when `omniqa init --force` writes them again.
- aa9c744: The setup steps of a GitLab project say to protect each branch the tests run on and to keep Protect variable ticked: GitLab gives a protected variable only to a protected branch's pipelines, so on any other branch a run has neither its keys nor `GITLAB_TOKEN`. `omniqa init` lists it under To do, and the deploy setup's first step ends with it.
- @omniqa/browser@0.32.0
  - @omniqa/core@0.32.0
  - @omniqa/device@0.32.0
  - @omniqa/github@0.32.0
  - @omniqa/gitlab@0.32.0
  - @omniqa/web@0.32.0

## 0.31.0

The first public release.

- OmniQA is an AI-first testing tool: point it at your product (the site, the repositories, the docs) and its agent interviews you, learns how the product works, plans the tests with you, writes them, runs them on its own runner and browser driver, and keeps the knowledge and the tests current as the product changes.
- Agentic end-to-end tests, whose steps are written the way a user acts, in desktop and mobile browsers, in Firefox and in native apps; deterministic API tests; visual tests that compare every page with its baseline.
- One line installs it on macOS and Linux: `curl -fsSL https://github.com/iaros-iaros/omniqa/releases/latest/download/install.sh | sh`. The download brings the Bun it runs on. `omniqa serve` also runs from the image `ghcr.io/iaros-iaros/omniqa`.
- Where to start: the [README](https://github.com/iaros-iaros/omniqa#readme), then [docs/install.md](https://github.com/iaros-iaros/omniqa/blob/main/docs/install.md); every command, file and switch is in [docs/reference.md](https://github.com/iaros-iaros/omniqa/blob/main/docs/reference.md).
