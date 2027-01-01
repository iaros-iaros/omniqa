import { test } from "node:test";
import assert from "node:assert/strict";
import { listSkills, loadSkill, SKILLS_DIR } from "../src/skills.ts";

test("the shipped skills load from the package by name", async () => {
  // Each is the instructions of an agent role the code loads by name: a file nothing loads is not shipped.
  assert.deepEqual(await listSkills(), ["fix-test", "knowledge", "port-admin", "qa-agent", "read-tests", "review-answer", "review-knowledge", "review-plan", "review-tests", "test-plan", "write-tests"]);
  assert.match(SKILLS_DIR, /packages\/omniqa\/skills\/$/);
  assert.match(await loadSkill("qa-agent"), /^# QA agent\n[\s\S]*never invent[\s\S]*production[\s\S]*secret/i);
  assert.match(await loadSkill("review-answer"), /^# Review an answer\n/);
  for (const name of ["test-plan", "write-tests"]) assert.match(await loadSkill(name), /^# [^\n]+\n\n[^\n]+\n/);
  await assert.rejects(loadSkill("../package"), /unknown skill "\.\.\/package"/);
  await assert.rejects(loadSkill("nope"), /unknown skill "nope"; shipped: fix-test, knowledge/);
});

test("the writer, reviewer and fixer skills carry the user-flow rule: one goto, then the clicks a user makes", async () => {
  const write = await loadSkill("write-tests");
  assert.match(write, /\n## User flows\n/);
  assert.match(write, /Bad[^\n]*\n[^\n]*"goto", "value": "\/categories\/widgets"[\s\S]*Good[^\n]*\n[^\n]*"do", "value": "click the Widgets category link"/, "the bad and the good example of a case that follows a link");
  assert.match(write, /"expectUrl", "value": "\/"/, "the root is checked as a path");
  // a session stays on the product's tab (the driver closes another one), so a link out is proven by its address
  assert.match(write, /A link that leaves the product \(another site, or another tab, which the session closes\) is the exception: the test does not click it, it asserts where the link points \(`the footer's chat link points to chat\.example\.com\/support`\)\./);
  assert.match(await loadSkill("review-tests"), /- User flow: [^\n]*a link that leaves the product, to another site or another tab, is not clicked: an `assert` on where it points is its proof\);/);
  assert.match(write, /- Never quote an account's values[^\n]*write_test` refuses[^\n]*redacted/, "no account value or secret in a step or its evidence");
  const review = await loadSkill("review-tests");
  assert.match(review, /- User flow: [^\n]*title[^\n]*clicks?[^\n]*navigate/);
  assert.match(review, /fine as they are: `toHaveURL\(\/\\\/categories\\\/widgets\/\)` is the path `\/categories\/widgets`[^\n]*only a hand-written pattern/, "the url checks OmniQA renders from a path are not a pattern to revise (the Opus reviewer revised one on the stage)");
  assert.match(await loadSkill("fix-test"), /one goto, the first step[^\n]*click/);
  // A control the change removed is said to be removed: a sync once told its reader the control was relabelled, and the test went on through a look-alike.
  assert.match(await loadSkill("fix-test"), /a control the change set removed was removed, never renamed or moved/);
});

test("the writer and the reviewer know the call of a steps function: the writer runs one whole where its flow goes through it, and the reviewer judges the call by the function's steps and not their words", async () => {
  const write = await loadSkill("write-tests");
  assert.match(write, /\n- Steps functions: [^\n]*run it in the session with `steps` at that point of the walk, in place of walking those steps, and write it as one step, `\{"kind": "steps", "value": "addToCart"\}`[^\n]*A function is called whole: [^\n]*walk your own `do` and `assert` steps[^\n]*an `assert` or an `expect` of the test's own\.\n/);
  assert.match(write, /`steps\(name\)` \(where the task lists steps functions\)/, "the tool is among the tools");
  assert.match(write, /steps \(`\{"kind": "steps", "value": "addToCart"\}`\), expectUrl/, "and the kind among the kinds");
  const review = await loadSkill("review-tests");
  assert.match(review, /\n- Steps functions: a line `await agent\.steps\.<name>\(\);` calls a steps function of the project[^\n]*never send the test back for the words of a function's step[^\n]*proven by an assertion of the test's own[^\n]*\n/);
});

test("the fixer knows the call of a steps function: it keeps the call, and leaves a step of the function to a person", async () => {
  assert.match(await loadSkill("fix-test"), /steps \(the call of a steps function, `\{"kind": "steps", "value": "addToCart"\}`: [^\n]*the step stays as it is, and is never replaced by steps of your own[^\n]*decide `unsure` and name the function and its step\)/);
});

test("the writer and the reviewer know that what lies over the page for every new visitor is answered by a step of the test, before its sign-in, and never by a seed", async () => {
  const write = await loadSkill("write-tests");
  const rule = /\n- What lies over the page for every new visitor until it is answered [^\n]*/.exec(write)?.[0] ?? "";
  assert.match(rule, /\(a cookie or an age notice, a tour of a first visit\) is part of the journey: a visitor answers it, so the test does, in a `do` step of its own where it shows \(`accept the cookie notice`, `skip the tour`\)\. What only stands beside the flow and blocks nothing \(a bar at the foot of the page, a tip\) is left alone\./);
  assert.match(rule, /the test's first step, before `login` or `signUp`: `open_session` with the path alone[^\n]*refused under such a notice[^\n]*`do` the answer, then sign in with `login`[^\n]*or sign up with `sign_up`[^\n]*after that `do`/);
  assert.match(rule, /the executor answered it on the way: `close` and walk again with the notice as a step of its own/);
  assert.match(rule, /never asked for in `cookies:` or `localStorage:`[^\n]*What shows only now and then \(a news or promo modal, a survey\) is no step[^\n]*On a read-only production/);
  assert.doesNotMatch(write, /A cookie banner, a modal or a sign-up prompt in the way is not part of the journey/);
  assert.match(write, /`open_session\(path\?, account\?\)`, `login\(account, wrongPassword\?\)`, `sign_up`, `do\(intent\)`/);
  assert.match(await loadSkill("review-tests"), /\n- Notices: a first step that answers what lies over the page for every new visitor \(a cookie or an age notice, a tour of a first visit\) is the flow as a visitor makes it[^\n]*`login` or `signUp` step stands after it[^\n]*never ask for it to be dropped/);
});

test("the reviewer knows what the case's earlier rounds sent back: what the list at the end of the facts is, and that nothing in it is asked for again", async () => {
  const review = await loadSkill("review-tests");
  assert.match(review, /\nFrom a case's second round on the facts end with what the reviewer sent back in the rounds before, round by round\. The test is the writer's answer to the last of them, and what a round sent back stays wrong: never ask for it as the change to make \([^\n)]*\)\.[^\n]*\n/);
});

test("the reviewer names every change in the one answer of its round: each step that must change, and a fault that holds for several steps for each of them", async () => {
  const review = await loadSkill("review-tests");
  assert.match(review, /\nOtherwise answer revise with concrete feedback naming every step that must change \(its number or text\) and what must change in each, all of it in this one answer: [^\n]*A fault that holds for several steps is named for each of them \([^\n)]*\)\. In evidence quote [^\n]*\n/);
});

test("the reviewer knows the steps a first run could not repeat: what the list under the run's line is, what to ask for of a do and of an assert, and that a step no wording repeats is no reason to revise", async () => {
  const review = await loadSkill("review-tests");
  assert.match(review, /its first run \([^\n)]*: passed, model calls; under it the steps that run could not repeat as the walk had recorded them, where there were any\)/);
  const rule = /\n- Repeats: [^\n]*/.exec(review)?.[0] ?? "";
  assert.match(rule, /kept to be repeated from its recording, with no model asked/);
  assert.match(rule, /`healed step N \(…\): replay missed action …`[^\n]*the element's place alone[^\n]*each press a `do` of its own/);
  assert.match(rule, /`re-verified step N \(…\): evidence "A" -> "B"`[^\n]*Where the two differ[^\n]*a claim that names only what both share[^\n]*Where they read the same[^\n]*the screenshot alone shows them/);
  assert.match(rule, /is no reason to revise: no wording repeats it/);
  assert.match(review, /\n- Never replayed: [^\n]*no step is listed as not repeated there/);
});

test("the writer, the reviewer and the fixer know the mail steps: a letter is read at the test's own address where the product has a mailbox, and an email is a promise a test keeps there", async () => {
  const write = await loadSkill("write-tests");
  assert.match(write, /\nWhere the product summary names a mailbox, [^\n]*`open_session` with `signUp` signs the account up at it[^\n]*`mailExpect`[^\n]*empty value first[^\n]*never a code, a link or an address[^\n]*after a `signUp` or a `mailFill`/);
  assert.match(write, /`mail\(kind, subject\?, value\?\)` \(where there is a mailbox\)/);
  const review = await loadSkill("review-tests");
  assert.match(review, /\n- Mail: [^\n]*the test's own address[^\n]*`mail\.expect`/);
  assert.match(review, /a message in another system, an email where the product summary names no mailbox/);
  assert.match(await loadSkill("fix-test"), /or a mail step \(mailFill, mailOpen, mailExpect, mailCode, which keep their `subject`\)[^\n]*at least one assert, expectUrl, expectTitle or mailExpect remains/);
  assert.match(await loadSkill("read-tests"), /\n- The mailbox the tests read letters from, [^\n]*\(Mailpit, MailHog, Mailosaur, Mailtrap or another\)[^\n]*the environment variables the suite reads its address, its user and its password, API key or token from, the variable of the service's id of the box[^\n]*what every address's own part must start with[^\n]*Names only/, "the read of the team's tests finds the mailbox the offer comes from");
});

test("the writer, the reviewer and the fixer know the admin steps: an action of .omniqa/admin.ts is run through the admin API on the account the test signed up, which then signs in again, and proves nothing by itself", async () => {
  const write = await loadSkill("write-tests");
  assert.match(write, /\nWhere the task lists admin actions \(the project's `\.omniqa\/admin\.ts`\), [^\n]*`open_session` with `signUp`, then `admin` with the action[^\n]*never in the page[^\n]*the page is read again after it[^\n]*Only the listed actions exist[^\n]*`login_again`[^\n]*"loginRefused"[^\n]*"loginError"/);
  assert.match(write, /`admin\(action, args\?\)` \(where there is `\.omniqa\/admin\.ts`\), `login_again\(refused\?\)`, `close`/);
  assert.match(write, /signUp, loginAgain, loginRefused, admin \(`\{"kind": "admin", "value": "add subscription", "args": "\{\\"tier\\": \\"pro\\"\}"\}`\), do, assert/);
  const review = await loadSkill("review-tests");
  assert.match(review, /`signUp` \(then `loginAgain`, or `loginRefused` with `loginError <text>`: that account signs in again\), `admin <action>` \(an action of the project's `\.omniqa\/admin\.ts`\), `do`/);
  assert.match(review, /\n- Admin: an `admin` step runs an action of `\.omniqa\/admin\.ts` [^\n]*through the product's admin API[^\n]*it proves nothing by itself[^\n]*what the member sees or can do after it/);
  assert.match(await loadSkill("fix-test"), /signUp, loginAgain, loginRefused, admin \(an action of the project's `\.omniqa\/admin\.ts`, which no product change rewrites: the step stays as it is, with its `args`\), do, assert/);
});

test("the planner plans a flow that needs what the product's admin does where .omniqa/admin.ts has the action, and leaves it out with the action that would allow it where it has none; the plan reviewer asks the same", async () => {
  const plan = await loadSkill("test-plan");
  assert.match(plan, /\n- Admin: what the product's admin does [^\n]*is no step a user takes[^\n]*the Admin actions line \(of `read_product`, or of the task\)[^\n]*on a new account it signs up[^\n]*on a tier where mutations are on and the account the line names exists[^\n]*`a new account, signed up in the test; admin: add subscription`[^\n]*Where the line says no test can run them yet, each such flow is in `leftOut` with the account it names[^\n]*Without the line, or where it lists no action for the flow, the flow is in `leftOut`, with the action `\.omniqa\/admin\.ts` would need\.\n/);
  assert.match(plan, /an environment the product is not yet tested on, an action in `\.omniqa\/admin\.ts`\. Leave it out/, "what would allow a flow that is left out");
  const review = await loadSkill("review-plan");
  assert.match(review, /\n- Admin: where the facts carry an Admin actions line, [^\n]*belong in the plan[^\n]*A case that needs an admin action the line does not list, any such case where the line says no test can run them yet, or where the facts carry no line, cannot be written: it leaves the plan\.\n/);
});

test("the planner plans the flows a letter proves where the product has a mailbox, on an account signed up in the test, and leaves them out without one; the plan reviewer asks for them", async () => {
  const plan = await loadSkill("test-plan");
  assert.match(plan, /\n- Mail: where the product summary names a mailbox, [^\n]*an address of its own[^\n]*`a new account, signed up in the test`[^\n]*types that address into[^\n]*never about the letters sent to an account of product\.yaml[^\n]*Without a mailbox[^\n]*`leftOut`/);
  assert.match(plan, /read a mailbox, and the product summary names none`\)/);
  assert.match(plan, /a code that arrives by message is not known in advance, so no such case on that tier, unless it comes by email to the test's own address \(see Mail\)\./);
  const review = await loadSkill("review-plan");
  assert.match(review, /\n- Testable sign-in: [^\n]*or, where the product summary names a mailbox, signs in at the test's own address by a code or a link a letter brings/);
  assert.match(review, /\n- Mail: where the product summary names a mailbox, [^\n]*a new account the test signs up[^\n]*leaving them out is missing coverage[^\n]*an account of product\.yaml cannot be written/);
});

test("the test reviewer takes a value the facts show the product fixes as stable, a count included (the shop's stock cost a round)", async () => {
  const assertions = /\n- Assertions: [^\n]*/.exec(await loadSkill("review-tests"))?.[0] ?? "";
  assert.match(assertions, /changes per load[^\n]*\. A value the facts show the product fixes is stable, a count included: /);
  assert.match(assertions, /fixes is stable[^\n]*the case or a section it cites states[^\n]*Observed line[^\n]*first run found again on its own load with no model call/, "the case and its cited knowledge, an API test's captured answer, or the first run's replay of the evidence");
  assert.match(await loadSkill("review-tests"), /^# Review tests\n\n[^\n]*the facts you are given: [^\n]*the knowledge sections the case cites \(clipped\)/);
});

test("the test reviewer judges the steps another device recorded its own way on its first run, which nobody else looks at: a menu opened first is that device's way, a control that only looks alike is a revise that names the step and the device", async () => {
  const review = await loadSkill("review-tests");
  assert.match(review, /^# Review tests\n\n[^\n]*did not fit the page of another device \(a phone keeps a menu behind a button\), [^\n]*follow under a line that names the device, with the numbers they have in the list\.\n/, "the facts say what the lines under a device's name are");
  const observable = /\n- Observable: [^\n]*/.exec(review)?.[0] ?? "";
  assert.match(observable, /An action marked `\(changed nothing on the page\)` [^\n]*on the device whose step it is\. Beside actions that did change it that is no fault[^\n]*a step whose only action changed nothing proves nothing on that device[^\n]*it is wrong there unless a later step's evidence could not be on the page without it\. A step another device/, "the note recordedStepLines puts behind an action the page did not answer");
  assert.match(observable, /A step another device recorded its own way [^\n]*must do what the step's words say, on the control the step names \(a menu opened first is fine, another control that only looks alike is not\), and the evidence an `assert` quoted there must prove its claim\./);
  assert.match(observable, /answer revise with feedback that names the step and the device[^\n]*names the control on both\.$/);
});

test("the writer words a step as the approved tests of its case's group word it, and the reviewer sends no do back for those words and judges what the test proves by the test alone (two tests of one flow, worded apart, each recorded the flow its own way, and one passed where the other did not)", async () => {
  const same = /\n- Same step, same words: [^\n]*/.exec(await loadSkill("write-tests"))?.[0] ?? "";
  assert.match(same, /the approved tests of this case's group \(the tests of its tag\) may follow, each with its steps[^\n]*walk it and write it in their words, letter for letter/);
  assert.match(same, /They show how a step is worded, never what this case needs: leave out a step of theirs that this case's title does not need[^\n]*`read_test` shows their files\.$/);
  const review = await loadSkill("review-tests");
  assert.match(review, /\n\nWhere the case's group \(its tag\) has approved tests, the facts carry them as well: [^\n]*\n\nFrom a case's second round on the facts end with what the reviewer sent back/);
  const group = /\n- Group: [^\n]*/.exec(review)?.[0] ?? "";
  assert.match(group, /A `do` that reads as a `do` of theirs is not sent back for its words, only for what the facts show of it in this test \(its recording did something other than its intent, or the first run could not repeat it\)/);
  assert.match(group, /other words alone are no reason to revise\. The approved tests are no measure of what this test has to prove: [^\n]*an `assert` is judged as any `assert` is\.$/);
});

test("the writer and the reviewer know that an assert with a timeout stops waiting once nothing is being made, which the writer answers with another claim or another step, not with more time (seven asserts of one run waited five minutes each for something the page would never show)", async () => {
  const waits = /\n- A result the product is still making [^\n]*/.exec(await loadSkill("write-tests"))?.[0] ?? "";
  assert.match(waits, /It passes as soon as the result is there, and fails before its time once nothing on the page is still being made \(the error says so\)\. More time would not have helped then: read `snapshot`, and change the claim[^\n]*or the step before it/);
  assert.match(await loadSkill("review-tests"), /`assert` \(a claim about visible text; with `\{ timeout: … \}` [^\n]*it passes as soon as the claim holds and fails once nothing on the page is still being made\)/);
});

test("the writer and the reviewer know what the Never replayed line of a task means: an assert may claim what a generated result holds, which the rule about evidence that holds on the next visit would refuse, while what a step types stays the same on every run", async () => {
  const write = /\n- Never replayed: [^\n]*/.exec(await loadSkill("write-tests"))?.[0] ?? "";
  assert.match(write, /where the task carries a `Never replayed` line, the model walks this test on every run[^\n]*There, and only there, an assert may claim what a generated result holds[^\n]*`the reply answers the question about delivery times`[^\n]*its evidence need not hold on the next visit/);
  assert.match(write, /other words typed[^\n]*goes to the reviewer and rewrites the recording[^\n]*a `do` that types gives its words in full/, "a value typed anew is another action, as sameAction reads it");
  const review = await loadSkill("review-tests");
  assert.match(review, /\n- Never replayed: where the facts carry a `Never replayed` line, [^\n]*An assert may claim there what a generated result holds[^\n]*the rule that the recorded evidence holds on the next visit does not apply to it[^\n]*model calls on the first run are no fault[^\n]*what a picture shows is no promise that no step can prove[^\n]*Without that line every rule here stands as it is\.\n/);
  assert.match(await loadSkill("qa-agent"), /its `noReplay` names the test's group \(`noReplay: \["@chat"\]`, a group being a test's first tag\)/);
});

test("a result that is another one on every run is claimed as having come, never by what it holds: the writer asserts it with a timeout right after the step that starts it, and the reviewer takes what appeared for its proof, asks for the timeout where it is missing, and hands a result that only a quote speaks for to a human (two cases that passed on both devices were refused three rounds over for a quote of a chat's reply)", async () => {
  const write = await loadSkill("write-tests");
  const anew = /\n- A result the product makes anew on every run [^\n]*/.exec(write)?.[0] ?? "";
  assert.match(anew, /\(a chat's reply, a generated text, a picture, a video\)[^\n]*right after the step that starts it, always with a `timeout`[^\n]*`a reply from the assistant appeared under the sent message`[^\n]*never what it holds/);
  assert.match(anew, /`appeared: 1 × div words left; gone: moving`[^\n]*a block by what a user sees of it[^\n]*never by a class name[^\n]*a later run waits for just that, with no model call[^\n]*Where the answer is a quote of the result, the page gave no block to count/);
  assert.match(anew, /the page gave no block to count \(a picture drawn again in place, a result that was there the moment its step was done\): [^\n]*A quote is also the answer where a `mail`, `admin` or `login_again` step stands between the step that starts the result and its assert[^\n]*such a step belongs before the step that starts the result/, "a fixture's step ends what an assert counts from");
  assert.doesNotMatch(write, /waits for the words this assert quoted/, "the way round it that came before");
  const review = await loadSkill("review-tests");
  const assertions = /\n- Assertions: [^\n]*/.exec(review)?.[0] ?? "";
  assert.match(assertions, /evidence of the form `appeared: 1 × div words left; gone: moving`[^\n]*is proof that the result came and is finished, and it holds on every run[^\n]*A quote of what a generated result holds is gone on the next visit and is no evidence[^\n]*without a `timeout`, ask for one/);
  // The same rule refuses evidence whose counts change per load, and this one is another from run to run.
  assert.match(assertions, /one more block of that kind than before the step that started it \(`1 × div words left, 2 before` where the page had two already, a number that may be another on the next run\)/);
  assert.match(assertions, /A kind says what a user sees of the block[^\n]*`div\.reply`[^\n]*an earlier version[^\n]*the same proof[^\n]*It is none where the kind says that the block is something else than the claim \(words where the claim is a picture\)/);
  assert.match(review, /a rewrite cannot help: [^\n]*Nor can it help where, in a test that later runs replay, an assert with a `timeout` on a generated result has only a quote of that result for evidence: [^\n]*`needsHuman` is true[^\n]*into `noReplay` in `\.omniqa\/product\.yaml`[^\n]*on every run\. [^\n]*Otherwise `needsHuman` is false\.\n/);
});

test("the writer and the reviewer know a claim that counts its results: the number is said in the claim, the proof is that so many came, and a proof of one under such a claim proves the first alone", async () => {
  const anew = /\n- A result the product makes anew on every run [^\n]*/.exec(await loadSkill("write-tests"))?.[0] ?? "";
  assert.match(anew, /Where the case counts its results \(a batch of four pictures\), say the number in the claim \(`four new pictures appeared in the gallery`\): the answer is then `appeared: 4 × img picture`, and a later run waits for all four\./);
  const assertions = /\n- Assertions: [^\n]*/.exec(await loadSkill("review-tests"))?.[0] ?? "";
  assert.match(assertions, /A claim that counts its results \(`four new pictures appeared`\) is proven by as many, `appeared: 4 × img picture`; `appeared: 1 ×` under such a claim proves the first of them alone: ask for a claim that says the number plainly\./);
});

test("a login step is asked only for an account product.yaml has; a sign-in the case states for any other actor is typed, and a step is phrased so the next run can repeat it (a product signing in by phone and one-time code lost five passing tests to the reviewer, a sixth to a booked time slot)", async () => {
  const preconditions = /\n- Preconditions: [^\n]*/.exec(await loadSkill("review-tests"))?.[0] ?? "";
  assert.match(preconditions, /an account of product\.yaml \(the facts list them\) is honoured by a `login` step/);
  assert.match(preconditions, /`login` takes no other account: [^\n]*typed as `do` steps[^\n]*do not ask for a `login` step there/);
  assert.match(await loadSkill("review-tests"), /^# Review tests\n\n[^\n]*the environments, the accounts of product\.yaml, /);
  const write = await loadSkill("write-tests");
  assert.match(write, /`login <account>` when the preconditions name an account of product\.yaml \(the task lists them; never type its credentials yourself\)/);
  assert.match(write, /\nAn account product\.yaml does not have [^\n]*do not try other spellings[^\n]*no password[^\n]*`do` steps[^\n]*takes a password[^\n]*must be added to `\.omniqa\/product\.yaml`/);
  assert.match(write, /\n- Repeatable: [^\n]*the first run[^\n]*`click the first free time`[^\n]*not by the value you saw/);
});

test("the writer knows what a disabled row is, and that a step waits for a page that is still working: it writes the next click and no step that only waits", async () => {
  const write = await loadSkill("write-tests");
  assert.match(write, /\n- A step the product does not take [^\n]*A row marked `disabled` takes no action yet: [^\n]*a field to fill, a box to tick[^\n]*a step of the flow/);
  assert.match(write, /\n- A page that is still working when the next step comes [^\n]*`disabled`[^\n]*three minutes at most[^\n]*on every run[^\n]*no step that only waits/);
});

test("the planner promises of an API case only what its test asserts, never a value inside a successful answer (a health check titled with the values of its fields ended needs-human)", async () => {
  assert.match(await loadSkill("test-plan"), /No claim about the console, a network request, timing, the body of a successful HTML answer or a value inside a successful JSON answer \(a test asserts its keys, never what they hold\): /);
});

test("an API test keeps a redirect as its answer: the writer, the reviewer and the planner know its status and where it points are what a test asserts (a guest sent to the login page read as 200 text/html, so no test could say the guest was turned away)", async () => {
  assert.match(await loadSkill("write-tests"), /A redirect is the answer, not a detour: [^\n]*without following it[^\n]*the redirect's own status and the path of its `Location`[^\n]*`api: \{ mode: page \}`[^\n]*followed/);
  const review = await loadSkill("review-tests");
  assert.match(review, /An API test: the status, the content type, the top-level JSON keys and the cookies set or cleared, for an answer that redirects its own status and the path of its `Location` \(the request is made with `maxRedirects: 0`[^\n]*\), the `before` requests/);
  assert.match(/\n- Errors: [^\n]*/.exec(review)?.[0] ?? "", /turned away by a redirect \(a guest sent to the login page\) is proven by the redirect's status and its `Location`/);
  assert.match(await loadSkill("test-plan"), /the top-level keys, the message of an error answer and, for an answer that redirects, its status and where it points\./);
});

test("the planner suggests a case with a signed-in actor only where a test can sign in, and the plan's reviewer does not ask for one that cannot be written (a product signing in by phone and one-time code has no account to log in with; a test that cannot be written is not suggested)", async () => {
  const plan = await loadSkill("test-plan");
  assert.match(plan, /\n- Sign-in: a case with a signed-in actor is planned only where a test can sign that actor in; the Sign-in line \(of `read_product`, or of the task\) says what holds here\. /);
  assert.match(plan, /Without one, a test can only type what a user types, and it never types a password: [^\n]*write that sign-in into the preconditions[^\n]*on the tier where those values hold[^\n]*a code that arrives by message[^\n]*Otherwise \(a password and no account\) plan no case with a signed-in actor[^\n]*An API case with a signed-in actor always needs an account of product\.yaml/);
  const review = await loadSkill("review-plan");
  assert.match(review, /^# Review a test plan\n\n[^\n]*whether they are read-only, how a test can sign in, the routes/);
  assert.match(review, /\n- Testable sign-in: a case with a signed-in actor names an account the facts list, or, where they list none, states in its preconditions a sign-in a test can type/);
  assert.match(/\n- Coverage: [^\n]*/.exec(review)?.[0] ?? "", /A journey no test can perform here is not missing coverage/);
});

test("the planner says what its plan leaves out where the user is shown it: in write_plan's leftOut, a line each with why and what would allow it (its closing summary went to the transcript, and no one read it)", async () => {
  const plan = await loadSkill("test-plan");
  assert.match(plan, /\n4\. `write_plan` once with the whole plan and, in `leftOut`, what it leaves out\. It assigns the ids, /);
  assert.match(plan, /\n`write_plan` takes `\{"suites": \[[^\n]*\], "leftOut": \["Orders: [^\n"]*would allow it\."\]\}`\.\n/);
  assert.match(plan, /\n`leftOut` is what the user reads beside the plan: one line for each thing the plan does not cover although the product has it or the user asked for it, 8 at most, the most important first\. A line names what is left out, why no test can do it here, and what would allow it: an account in `\.omniqa\/test-accounts\.yaml`, a switch of `\.omniqa\/product\.yaml` \([^\n)]*\), an environment[^\n]*\. Leave it out when the plan leaves nothing out[^\n]*\n/);
  // The two places that sent it elsewhere: the sign-in rule ("the user is told") and a round with feedback ("your summary says").
  assert.match(/\n- Sign-in: [^\n]*/.exec(plan)?.[0] ?? "", /What no test can do is not in the plan: `leftOut` names it, with what would allow it\.$/);
  assert.match(plan, /What it asks for and no test can do here stays out, and `leftOut` says in one line why and what would allow it[^\n]*\. The task lists what your previous plan left out: name again what is still left out, and drop what the plan now covers\.\n?$/);
  for (const gone of ["the user is told", "your summary says"]) assert.ok(!plan.includes(gone), `test-plan.md still says ${JSON.stringify(gone)}`);
});

test("the planner plans an action and its reaction, never an element's presence, and has no size to reach; the plan's reviewer judges by the same rule (a plan of 'a guest sees …' cases padded to a size)", async () => {
  const plan = await loadSkill("test-plan");
  assert.match(plan, /\n- A case is an action and the product's reaction: what the actor does \(follows a link, submits a form, picks an option, signs in, calls an endpoint\) and what the product does in answer \(where the actor lands, what changes, what is confirmed or refused, what it shows for the actor's state: an empty list for a new account, the price of their plan\)\. /);
  assert.match(plan, /That an element is there \(a button, a field, a heading, a text\) is never a case: it is a step of the case that uses the element\. `A guest sees a Sign up button on the home page` is not a case; `A guest signs up through the Sign up button on the home page` is, and seeing the button is its first step\. /);
  assert.match(plan, /Wording and looks \(a title that reads differently, a colour, a spacing, an image, an order\) are never a case: a visual check covers them\./);
  // a case that expects a defect would keep it: a sync once proposed `… remains on the landing page instead of jumping to its start section` for a link whose address a commit had removed
  assert.match(plan, /An action the product does not answer is never a case either: a link that leads nowhere, a button that changes nothing, a form that does not send is a defect to report, and a case that expects it would keep it \(`A guest follows the Pricing link and stays on the home page` is not a case\)\./);
  assert.match(plan, /A suite is a feature a user would name \(sign up, checkout, sharing\), not a page\. A first plan has at most 12 suites of at most 8 cases each, and only the team's own tests \(below\) take it past that: as large as the product's functionality and no larger\. A small product has a small plan; never add a case to reach a size\./);
  // the maintainer's choice: every flow of the team's own tests that a test can do is planned, past the limit, and so long a plan is written in parts
  assert.match(plan, /\n- The tests the team already has [^\n]*Each one a test can do here is a case, however large that makes the plan; [^\n]*Their flows no test can do here are in `leftOut`, a line for each reason with the files it holds for /);
  assert.match(plan, /\n4\. [^\n]* A plan of more than 40 cases does not fit in one answer: `write_plan` takes the first suites and `add_suites`, with the same arguments, the rest, 40 cases or fewer a call; a suite named again by its slug takes the cases\.\n/);
  // what a hand-written suite of the maintainer's tests per feature: the flow per kind of actor, the rules with the product's answer, round trips, one actor's effect on another, one walk for many pages
  assert.match(plan, /\n- For each feature, plan in this order, as far as the knowledge shows them: the flow that makes the feature worth having, once for each kind of actor the product treats differently \(a guest, a member, a subscriber\); the rules it enforces, each with the answer the product gives \(a wrong password, an email already taken, a limit reached, a paid action asked of a free account\); the round trip of what it creates \(created, found where a user would look for it, removed and gone\); what one actor's action changes for another \(a link a member shares opens for a guest\)\. /);
  assert.match(plan, /A flow the product offers in several ways \(signing in by password and by emailed code\) is a case for each way\. Where one check holds for many pages or items \(every menu entry opens its page, every category card opens its category\), plan one case that walks them, never a case each\./);
  assert.match(plan, /Name the actor's state when the product answers differently for it: `A guest is asked to sign in at checkout`\./);
  // a stage and production are two products to test: a case runs on one tier, prod holds the critical journeys alone, and every case carries one tag
  assert.match(plan, /\n- A case runs on one tier \(`"tier": "dev"` or `"tier": "prod"`\), never both: [^\n]*plan the dev tier broadly[^\n]*give the prod tier the critical journeys alone: reaching the product, signing in, the core flow, paying\. [^\n]*a journey wanted on both is two cases\. Where the product has one tier, plan that tier in full\./);
  assert.match(plan, /\n- Every case carries one tag \(`"tags": \["@auth"\]`\): the area of the product it belongs to most[^\n]*The same area carries the same tag in every suite, kind and tier[^\n]*Never tag the kind, the tier or the priority\./);
  // half the cases of a real plan carried two or three, and only the first was their group: over such a plan a case keeps its first, so it stays where it stood
  assert.match(/\n- Every case carries one tag [^\n]*/.exec(plan)?.[0] ?? "", /When you revise a plan, keep its tags unless the feedback asks for others; a case whose row carries several, from an earlier OmniQA, takes the first alone, so it stays in its group\. That holds for a case that has its test too: its row keeps the tags its test carries, whatever you write\.$/);
  assert.match(plan, /\n4\. [^\n]* refuses a case without a tag or with more than one, a mutating production case on a read-only tier, /);
  assert.match(plan, /On a read-only tier the actions are opening a page and following links, so its cases are navigations; a page that offers neither has no case there\./);
  assert.match(plan, /\n- Titles name the actor, the action and the outcome in one sentence: `A guest opens a product from the search page and lands on its page`\./);
  assert.match(plan, /"cases": \[\{"title": "A guest opens a product from the search page and lands on its page"/);
  assert.match(plan, /\n- A link that leaves the product \(another site, or another tab\) is a case by where it points: a test stays on the product's own tab and cannot follow it, so the case is that the link carries the right address, never what the other side shows\. Title it so: `A guest finds the footer's chat link pointing to the support chat`\.\n/, "a case the writer cannot walk is not planned as a walk");
  for (const gone of ["5 to 12 suites", "pages load", "reading content", "one to three"]) assert.ok(!plan.includes(gone), `test-plan.md still says ${JSON.stringify(gone)}`);
  const review = await loadSkill("review-plan");
  assert.match(review, /\n- Functional: every case is an action and the product's reaction\. A case whose whole content is that an element, a text or a page is there \(`A guest sees the header links`\) leaves the plan, or is folded into the case that uses the element; what an actor sees is a case only as the product's answer to their state or action \(an empty list for a new account\)\. Wording and looks are never a case\. One case that walks many pages or items is fine; a case for each of them is not\./);
  assert.match(review, /a case for each of them is not\. A link that leaves the product \(another site, another tab\) is a case by where it points, since a test cannot follow it\.\n/, "and the reviewer does not take it for a presence check");
  assert.match(review, /\n- Size: a first plan has at most 12 suites of at most 8 cases each; more is a structure problem, except the cases of the team's own tests \(those citing a `tests\/` section\), which have no limit\. A small plan, or a suite of one case, is not: the plan is as large as the product's functionality\./);
  assert.match(/\n- Coverage: [^\n]*/.exec(review)?.[0] ?? "", /the flows they check that a test can do here have cases, whatever the plan's size: a file of theirs that no case cites is missing coverage unless no test can do its flows here\./);
  assert.match(/\n- Coverage: [^\n]*/.exec(review)?.[0] ?? "", /\(sign in, the core flow, paying\) have P0 cases/);
  // the row of a case that has its test, or that the user skipped, is as an earlier plan had it: the planner cannot change its tags, and a verdict that asks for it would end every round in revise
  assert.match(review, /\n- Tags: every case carries one \(`@auth`\), the same area of the product under the same tag across suites, kinds and tiers\. A case that carries several is feedback: it keeps the first alone\. So is a tag that names a kind, a tier or a priority, or that one case alone carries where a wider area's tag fits\. A row that names a test file, or that is `skipped`, is as an earlier plan left it, and the planner cannot change its tags: several there, or none, are no feedback\.\n/);
  for (const gone of ["the main content pages", "one-case suites", "5 to 12 suites", "one to three"]) assert.ok(!review.includes(gone), `review-plan.md still says ${JSON.stringify(gone)}`);
});

test("a case is one journey from one page: the planner plans pages nothing links together as a case each, the plan's reviewer sends one case over them back, the writer ends such a case at once and the QA agent changes the plan instead of running the writer again (one case over three shops' own pages took the writer 46 calls to give up on, twice more from the chat, and a plan round that kept it)", async () => {
  const plan = await loadSkill("test-plan");
  assert.match(plan, /plan one case that walks them, never a case each\. A case is one journey: its test opens one page and reaches every other page by a link or a button[^\n]*Pages that nothing in the product links together \(each tenant's own address[^\n]*\) are never one case: plan the flow on one of them, and on another only where the product behaves differently there[^\n]*, a case each with its own route\.\n/);
  assert.match(plan, /Feedback that asks for one case over pages nothing links together is answered with a case for each page\./);
  assert.match(await loadSkill("review-plan"), /\n- One journey: an e2e case's test opens one page and reaches every other page by a link or a button[^\n]*a case whose routes are pages nothing in the facts links together[^\n]*cannot be written as one test: it becomes a case for each page, or stays on one of them\./);
  assert.match(/\nA test reads like what a user does[^\n]*/.exec(await loadSkill("write-tests"))?.[0] ?? "", /no link or button that leads to a page the case names, the case cannot be written as one test: do not try other starting pages[^\n]*finish without writing, with one line that names the pages and says the plan needs a case for each\.$/);
  const qa = await loadSkill("qa-agent");
  assert.match(qa, /\n## A case that was not written\n\n- What a test can hold: an e2e test opens one page \(one `goto`, its first step\) and reaches every other page by clicking a link or a button[^\n]*A case that asks for more cannot be written, however often the writer runs\.\n/);
  assert.match(qa, /\n- Why: `status` has the writer's own words for its last attempt under `Writer:`[^\n]*a step of the writer's attempt, not of a test on disk[^\n]*\n/);
  assert.match(qa, /\n- What to do: a case that failed because of what it asks [^\n]*is fixed in the plan, never by another `write_tests`[^\n]*`propose_plan` with that as feedback once the user agrees\. Run `write_tests` again only after the case or the product changed[^\n]*\n/);
});
