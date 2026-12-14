import { test } from "node:test";
import assert from "node:assert/strict";
import { parseYaml } from "@omniqa/core";
import { deploySetup, type DeploySetup } from "../src/deploy-setup.ts";

const base: DeploySetup = {
  ci: "github",
  product: { host: "github", repo: "acme/web" },
  deployFrom: "github",
  environment: "production",
  keyEnvs: ["OPENROUTER_API_KEY"],
  otherEnvs: ["OMNIQA_FREE_EMAIL", "OMNIQA_FREE_PASSWORD"],
  tokenEnv: "PRODUCT_REPO_TOKEN",
  webhookEnv: "SLACK_WEBHOOK_URL",
};

/** The text as one line: an assertion on a sentence the wrap may have broken. */
const flat = (text: string): string => text.trim().replace(/\s+/g, " ");
const lines = (text: string): string[] => text.split("\n");
/** Steps 1 and 3: the text before step 2 and from step 3 on. */
const around = (text: string): string[] => [text.slice(0, text.indexOf("\n    2  ")), text.slice(text.indexOf("\n    3  "))];
const FINE = "make github.com → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token";

/** The look the maintainer approved on 2026-11-25, at 100 columns: a secret is its name and what it is, then where it is made, what it may do, where it goes. */
const EXPECTED = `  Set up  three steps; omniqa doctor prints them again
  OWNER/REPO is this repository's path once it has a remote

    1  Add the secrets of this repository
       Settings → Secrets and variables → Actions → New repository secret

       OPENROUTER_API_KEY  the model key, the one in .env

       OMNIQA_FREE_EMAIL, OMNIQA_FREE_PASSWORD
         the other names of .env.example (test accounts, device tokens)

       PRODUCT_REPO_TOKEN  only if acme/web is private: OmniQA reads it with this token
         make    github.com → Settings → Developer settings → Personal access tokens → Fine-grained
                 tokens → Generate new token
         allow   Repository access: only acme/web; Permissions: Contents: read-only

       SLACK_WEBHOOK_URL  only for notifications: a Slack incoming webhook, one channel
         make    api.slack.com/apps → Create New App → Incoming Webhooks → Activate → Add New
                 Webhook to Workspace → pick the channel → copy the URL

       Then Settings → Actions → General → Workflow permissions: allow GitHub Actions to create and
       approve pull requests

    2  Let the product's deploy start the run here

       OMNIQA_TRIGGER_TOKEN  lets acme/web's deploy start the run in this repository
         make    github.com → Settings → Developer settings → Personal access tokens → Fine-grained
                 tokens → Generate new token
         allow   Repository access: only OWNER/REPO (this one); Permissions: Contents: read and
                 write
         put in  acme/web → Settings → Secrets and variables → Actions

       In acme/web's deploy workflow, after the step that deploys:

         - run: |
             curl -sS -X POST -H "Authorization: Bearer $OMNIQA_TRIGGER_TOKEN" https://api.github.com/repos/OWNER/REPO/dispatches -d '{"event_type":"omniqa-deploy"}'
           env:
             OMNIQA_TRIGGER_TOKEN: \${{ secrets.OMNIQA_TRIGGER_TOKEN }}

    3  Try it
       Actions → omniqa deploy → Run workflow
`;

test("the QA repository on GitHub Actions, the product on GitHub deploying from GitHub Actions: the approved look", () => {
  assert.equal(deploySetup(base, 100), EXPECTED);
});

test("the product deploying from GitLab CI changes step 2 only: the token added as a masked variable, one block at the end of the deploy job's script, no env block", () => {
  const out = deploySetup({ ...base, deployFrom: "gitlab" });
  const text = flat(out);
  assert.ok(text.includes(`OMNIQA_TRIGGER_TOKEN lets acme/web's deploy start the run in this repository ${FINE} allow Repository access: only OWNER/REPO (this one);`));
  assert.ok(text.includes("put in acme/web → Settings → CI/CD → Variables → Add variable (masked) In acme/web's .gitlab-ci.yml, at the end of the deploy job's script:"));
  const l = lines(out);
  const block = l.indexOf("         - |");
  assert.ok(block > 0, "the curl as a block scalar of the script");
  assert.equal(l[block + 1], `           curl -sS -X POST -H "Authorization: Bearer $OMNIQA_TRIGGER_TOKEN" https://api.github.com/repos/OWNER/REPO/dispatches -d '{"event_type":"omniqa-deploy"}'`);
  assert.ok(!out.includes("env:"), "no env block");
  assert.ok(!out.includes("run:"), "no run step");
  assert.deepEqual(around(out), around(deploySetup(base)), "steps 1 and 3 do not change");
});

test("the product deployed from elsewhere: whatever deploys keeps the token in its secret store and runs a bare curl; a product on GitLab makes its read token in the product project", () => {
  const out = deploySetup({ ...base, deployFrom: "other", product: { host: "gitlab", repo: "acme/web" } });
  const text = flat(out);
  assert.ok(text.includes("put in the secret store of the machine or script that deploys, never a committed file After the deploy succeeded, run:"));
  assert.ok(lines(out).includes(`         curl -sS -X POST -H "Authorization: Bearer $OMNIQA_TRIGGER_TOKEN" https://api.github.com/repos/OWNER/REPO/dispatches -d '{"event_type":"omniqa-deploy"}'`), "a bare curl line");
  assert.ok(text.includes("PRODUCT_REPO_TOKEN only if acme/web is private: OmniQA reads it with this token make the product project → Settings → Access tokens → Add new token allow role Reporter; scopes read_api and read_repository on gitlab.com's Free plan: avatar → Edit profile → Access → Personal access tokens → Generate token → Legacy token, same scopes SLACK_WEBHOOK_URL"));
  assert.ok(!text.includes("only acme/web; Permissions: Contents: read-only"), "no GitHub recipe for a GitLab product");
  assert.ok(text.includes("1 Add the secrets of this repository Settings → Secrets and variables → Actions"), "the token is added where the QA repository's secrets go");
});

test("a QA project on GitLab CI: masked variables, GITLAB_TOKEN, a pipeline trigger token, the trigger curl on the project's instance and branch, OMNIQA_ENV on a web run", () => {
  const out = deploySetup({ ...base, ci: "gitlab", qaRepo: "acme/qa", qaUrl: "https://gitlab.example.com", qaBranch: "trunk" });
  const text = flat(out);
  assert.deepEqual(lines(out).slice(0, 2), ["  Set up  three steps; omniqa doctor prints them again", ""], "the remote names the project: no placeholder to explain");
  assert.ok(!out.includes("OWNER/REPO"));
  assert.ok(text.includes("1 Add the variables of this project Settings → CI/CD → Variables → Add variable (masked) OPENROUTER_API_KEY the model key, the one in .env GITLAB_TOKEN pushes the heals and opens merge requests make this project → Settings → Access tokens → Add new token allow role Maintainer; scopes api and write_repository on gitlab.com's Free plan: avatar → Edit profile → Access → Personal access tokens → Generate token → Legacy token, same scopes OMNIQA_FREE_EMAIL,"));
  assert.ok(!out.includes("GITHUB") && !out.includes("Workflow permissions"), "no pull-request permission line");
  assert.ok(text.includes("copy the URL Then Settings → Repository → Protected branches: protect each branch the tests run on. Keep Protect variable ticked on the variables: GitLab gives them only to a protected branch's pipelines 2 Let the product's deploy start the run here"), "step 1 ends with the branches to protect, as a GitHub repository's ends with its permission");
  assert.ok(text.includes("OMNIQA_TRIGGER_TOKEN lets acme/web's deploy start the run in this project make this project → Settings → CI/CD → Pipeline trigger tokens → Add new token put in acme/web → Settings → Secrets and variables → Actions"));
  assert.ok(text.includes(`PRODUCT_REPO_TOKEN only if acme/web is private: OmniQA reads it with this token ${FINE} allow Repository access: only acme/web; Permissions: Contents: read-only`), "the product's read token follows the product's host");
  const l = lines(out);
  const run = l.indexOf("         - run: |");
  assert.ok(run > 0, "the trigger curl as a workflow step, a block scalar");
  assert.deepEqual(l.slice(run + 1, run + 4), [`             curl -sS -X POST -F "token=$OMNIQA_TRIGGER_TOKEN" -F ref=trunk https://gitlab.example.com/api/v4/projects/acme%2Fqa/trigger/pipeline`, "           env:", "             OMNIQA_TRIGGER_TOKEN: ${{ secrets.OMNIQA_TRIGGER_TOKEN }}"]);
  assert.ok(out.endsWith("\n    3  Try it\n       Build → Pipelines → New pipeline, with a variable OMNIQA_ENV set to production\n"));
});

test("a GitLab token's block ends with where gitlab.com's Free plan, which has no project access tokens, makes it: under GITLAB_TOKEN and under a GitLab product's read token, and under no token of GitHub", () => {
  const l = lines(deploySetup({ ...base, ci: "gitlab", qaRepo: "acme/qa", product: { host: "gitlab", repo: "acme/web" } }, 100));
  const free = ["         on gitlab.com's Free plan: avatar → Edit profile → Access → Personal access tokens →", "         Generate token → Legacy token, same scopes", ""];
  const qa = l.indexOf("         allow   role Maintainer; scopes api and write_repository");
  assert.deepEqual(l.slice(qa + 1, qa + 4), free, "under the rows of GITLAB_TOKEN, wrapped as they are");
  const product = l.indexOf("         allow   role Reporter; scopes read_api and read_repository");
  assert.deepEqual(l.slice(product + 1, product + 4), free, "under the rows of the product's read token");
  assert.ok(!deploySetup(base, 100).includes("Free plan"), "a GitHub repository's tokens have no such line");
});

test("a QA project on GitLab CI with the product deployed from elsewhere: a bare curl to gitlab.com with the url-encoded placeholder and ref=main; a trailing slash on the instance url is tolerated", () => {
  const out = deploySetup({ ...base, ci: "gitlab", deployFrom: "other" });
  assert.ok(lines(out).includes(`         curl -sS -X POST -F "token=$OMNIQA_TRIGGER_TOKEN" -F ref=main https://gitlab.com/api/v4/projects/OWNER%2FREPO/trigger/pipeline`));
  assert.ok(flat(out).includes("OMNIQA_TRIGGER_TOKEN lets acme/web's deploy start the run in this project make this project → Settings → CI/CD → Pipeline trigger tokens → Add new token put in the secret store of the machine or script that deploys, never a committed file After the deploy succeeded, run:"));
  assert.equal(lines(out)[1], "  OWNER%2FREPO is this project, url-encoded, once it has a remote", "the placeholder is explained as the curl shows it");
  assert.ok(!out.includes("OWNER/REPO"));
  const slash = deploySetup({ ...base, ci: "gitlab", deployFrom: "other", qaRepo: "acme/qa", qaUrl: "https://gitlab.example.com/" });
  assert.ok(lines(slash).includes(`         curl -sS -X POST -F "token=$OMNIQA_TRIGGER_TOKEN" -F ref=main https://gitlab.example.com/api/v4/projects/acme%2Fqa/trigger/pipeline`));
  assert.equal(lines(slash)[1], "");
});

test("the pasted hook is valid YAML on both origins, for both QA hosts: block scalars, since a plain scalar may hold neither the curl's ': ' nor its quotes; the bare command is the same curl", () => {
  /** The hook's lines dedented to the file's own indentation: between the blank line under the line that says where it goes and the blank line before step 3. */
  const hook = (out: string): string => {
    const l = lines(out);
    const where = l.findIndex((line) => line.endsWith(" deploys:") || line.endsWith(" script:") || line.endsWith(" run:"));
    assert.ok(where > 0 && l[where + 1] === "", "the where line, a blank line under it");
    return `${l.slice(where + 2, l.indexOf("", where + 2)).map((line) => line.slice(9)).join("\n")}\n`;
  };
  for (const ci of ["github", "gitlab"] as const) {
    const s: DeploySetup = { ...base, ci, qaRepo: "acme/qa" };
    const curl = ci === "github" ? `curl -sS -X POST -H "Authorization: Bearer $OMNIQA_TRIGGER_TOKEN" https://api.github.com/repos/acme/qa/dispatches -d '{"event_type":"omniqa-deploy"}'` : `curl -sS -X POST -F "token=$OMNIQA_TRIGGER_TOKEN" -F ref=main https://gitlab.com/api/v4/projects/acme%2Fqa/trigger/pipeline`;
    assert.deepEqual(parseYaml(hook(deploySetup({ ...s, deployFrom: "github" }))), [{ run: `${curl}\n`, env: { OMNIQA_TRIGGER_TOKEN: "${{ secrets.OMNIQA_TRIGGER_TOKEN }}" } }], `${ci}: a workflow step with the token in its env`);
    assert.deepEqual(parseYaml(hook(deploySetup({ ...s, deployFrom: "gitlab" }))), [`${curl}\n`], `${ci}: one line of the script`);
    assert.equal(hook(deploySetup({ ...s, deployFrom: "other" })), `${curl}\n`, `${ci}: the bare command`);
  }
});

test("no line of other names when there are none, one name beside what it is; renamed tokenEnv and webhookEnv take the defaults' place; several model keys get a line each", () => {
  const out = deploySetup({ ...base, keyEnvs: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"], otherEnvs: [], tokenEnv: "WEB_TOKEN", webhookEnv: "TEAM_HOOK" });
  const text = flat(out);
  assert.ok(!text.includes("other names"));
  assert.ok(text.includes("ANTHROPIC_API_KEY the model key, the one in .env OPENAI_API_KEY the model key, the one in .env WEB_TOKEN only if acme/web is private:"));
  assert.ok(text.includes("TEAM_HOOK only for notifications"));
  assert.ok(!out.includes("PRODUCT_REPO_TOKEN"));
  assert.ok(!out.includes("SLACK_WEBHOOK_URL"));
  assert.ok(!out.includes("OMNIQA_FREE"));
  const named = lines(out).filter((line) => /^ {7}(ANTHROPIC_API_KEY|OPENAI_API_KEY|WEB_TOKEN|TEAM_HOOK|OMNIQA_TRIGGER_TOKEN) {2}\S/.test(line));
  assert.equal(named.length, 5, "a name, two spaces, what it is");
  assert.ok(lines(deploySetup({ ...base, otherEnvs: ["OMNIQA_FREE_EMAIL"] })).includes("       OMNIQA_FREE_EMAIL  the other names of .env.example (test accounts, device tokens)"));
});

test("every line fits the width except a pasted one, in every variant and at a narrow terminal; the labels share one column", () => {
  for (const w of [100, 60]) {
    for (const ci of ["github", "gitlab"] as const) {
      for (const deployFrom of ["github", "gitlab", "other"] as const) {
        for (const host of ["github", "gitlab"] as const) {
          const out = deploySetup({ ...base, ci, deployFrom, product: { ...base.product, host }, ...(ci === "gitlab" ? { qaRepo: "acme/qa" } : {}) }, w);
          for (const line of lines(out)) {
            // A pasted line (the curl, the workflow step around it) is never wrapped.
            if (line.includes("curl") || line.includes("secrets.OMNIQA_TRIGGER_TOKEN")) continue;
            assert.ok(line.length <= w, `${line.length} columns of ${w}: ${line}`);
            if (/^ {9}(make|allow|put in) /.test(line)) assert.match(line, /^ {9}.{6} {2}\S/, `the text of a labelled row at column 17: ${line}`);
          }
          assert.ok(lines(out).every((line) => line === line.trimEnd()), "no trailing spaces");
          assert.ok(out.endsWith("\n") && !out.endsWith("\n\n"));
        }
      }
    }
  }
});
