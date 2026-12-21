import { bold, dim, key, todo, width, wrap } from "./ui.ts";

/**
 * The three setup steps of the deploy flow, as omniqa init and omniqa doctor print them: the
 * secrets of the QA repository, the one token and one curl on the product side, a first run by hand. A secret is a block:
 * its name and what it is, then where it is made, what it may do and where it goes. Text from plain inputs: the callers
 * read the config, the remote and the stored answers.
 */

export type DeployFrom = "github" | "gitlab" | "other";

export interface DeploySetup {
  /** The QA repository's host, where its CI runs. */
  ci: "github" | "gitlab";
  /** owner/repo of the QA repository; undefined prints OWNER/REPO and says that doctor fills it in once there is a remote. */
  qaRepo?: string;
  /** A GitLab QA project's instance url (default https://gitlab.com); a trailing slash is tolerated. */
  qaUrl?: string;
  /** The QA repository's branch for the GitLab trigger (default main). */
  qaBranch?: string;
  product: { host: "github" | "gitlab"; repo: string };
  deployFrom: DeployFrom;
  /** The production environment's name. */
  environment: string;
  /** The model key variable names, distinct. */
  keyEnvs: string[];
  /** The other uncommented names of .env.example: test accounts, device tokens. */
  otherEnvs: string[];
  /** PRODUCT_REPO_TOKEN unless renamed. */
  tokenEnv: string;
  /** SLACK_WEBHOOK_URL unless renamed. */
  webhookEnv: string;
}

const TRIGGER = "OMNIQA_TRIGGER_TOKEN";
/** Under a step's title: `    1  `. */
const AT = 7;
/** The label column of a secret's rows: `put in`. */
const LABEL = 6;
/** A longer name (the list of other names) keeps its lines, what it is under it. */
const NAME_MAX = 34;

/** A secret: its name and what it is, then where it is made, what it may do and where it goes, as far as each applies, and a line on where it is made instead. */
interface Secret {
  name: string;
  what: string;
  make?: string;
  allow?: string;
  putIn?: string;
  note?: string;
}

interface Step {
  title: string;
  /** Where to click. */
  path?: string;
  secrets?: Secret[];
  after?: string | undefined;
  /** Lines to paste; never wrapped. */
  paste?: string[];
}

/** What follows the QA repository's host: where the secrets go, how the trigger token is made, the curl, the first run. */
interface Host {
  title: string;
  place: string;
  /** A secret of step 1 after the model keys (GitLab's GITLAB_TOKEN). */
  token?: Secret;
  /** The last line of step 1 (GitHub's workflow permission, GitLab's protected branches). */
  closing?: string;
  /** What the trigger token starts a run in. */
  here: string;
  trigger: (qa: string) => Pick<Secret, "make" | "allow">;
  curl: (s: DeploySetup, qa: string) => string;
  tryIt: (s: DeploySetup) => string;
}

/** What follows where the product deploys from: where the trigger token goes, where the curl goes and how. */
interface Origin {
  putIn: (repo: string) => string;
  where: (repo: string) => string;
  /** The curl as the lines to paste, byte-identical across origins: a YAML block scalar in a workflow step or a script line, since a plain scalar may hold neither its `: ` nor its quotes; bare for a shell. */
  hook: (curl: string) => string[];
}

/** gitlab.com's Free plan has no project access tokens: where a token with the same scopes is made there. */
export const GITLAB_FREE = "on gitlab.com's Free plan: avatar → Edit profile → Access → Personal access tokens → Generate token → Legacy token, same scopes";
export const FINE_GRAINED = "github.com → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token";

const CI: Record<DeploySetup["ci"], Host> = {
  github: {
    title: "Add the secrets of this repository",
    place: "Settings → Secrets and variables → Actions → New repository secret",
    closing: "Then Settings → Actions → General → Workflow permissions: allow GitHub Actions to create and approve pull requests",
    here: "this repository",
    trigger: (qa) => ({ make: FINE_GRAINED, allow: `Repository access: only ${qa} (this one); Permissions: Contents: read and write` }),
    curl: (_s, qa) =>
      `curl -sS -X POST -H "Authorization: Bearer $OMNIQA_TRIGGER_TOKEN" https://api.github.com/repos/${qa}/dispatches -d '{"event_type":"omniqa-deploy"}'`,
    tryIt: () => "Actions → omniqa deploy → Run workflow",
  },
  gitlab: {
    title: "Add the variables of this project",
    place: "Settings → CI/CD → Variables → Add variable (masked)",
    closing: "Then Settings → Repository → Protected branches: protect each branch the tests run on. Keep Protect variable ticked on the variables: GitLab gives them only to a protected branch's pipelines",
    token: {
      name: "GITLAB_TOKEN",
      what: "pushes the heals and opens merge requests",
      make: "this project → Settings → Access tokens → Add new token",
      allow: "role Maintainer; scopes api and write_repository",
      note: GITLAB_FREE,
    },
    here: "this project",
    trigger: () => ({ make: "this project → Settings → CI/CD → Pipeline trigger tokens → Add new token" }),
    curl: (s, qa) =>
      `curl -sS -X POST -F "token=$OMNIQA_TRIGGER_TOKEN" -F ref=${s.qaBranch ?? "main"} ${(s.qaUrl ?? "https://gitlab.com").replace(/\/+$/, "")}/api/v4/projects/${encodeURIComponent(qa)}/trigger/pipeline`,
    tryIt: (s) => `Build → Pipelines → New pipeline, with a variable OMNIQA_ENV set to ${s.environment}`,
  },
};

const FROM: Record<DeployFrom, Origin> = {
  github: {
    putIn: (repo) => `${repo} → Settings → Secrets and variables → Actions`,
    where: (repo) => `In ${repo}'s deploy workflow, after the step that deploys:`,
    hook: (curl) => ["- run: |", `    ${curl}`, "  env:", "    OMNIQA_TRIGGER_TOKEN: ${{ secrets.OMNIQA_TRIGGER_TOKEN }}"],
  },
  gitlab: {
    putIn: (repo) => `${repo} → Settings → CI/CD → Variables → Add variable (masked)`,
    where: (repo) => `In ${repo}'s .gitlab-ci.yml, at the end of the deploy job's script:`,
    hook: (curl) => ["- |", `  ${curl}`],
  },
  other: {
    putIn: () => "the secret store of the machine or script that deploys, never a committed file",
    where: () => "After the deploy succeeded, run:",
    hook: (curl) => [curl],
  },
};

/** How the product repository's read token is made, by the product's host. */
const PRODUCT_TOKEN: Record<DeploySetup["product"]["host"], (repo: string) => Pick<Secret, "make" | "allow" | "note">> = {
  github: (repo) => ({ make: FINE_GRAINED, allow: `Repository access: only ${repo}; Permissions: Contents: read-only` }),
  gitlab: () => ({ make: "the product project → Settings → Access tokens → Add new token", allow: "role Reporter; scopes read_api and read_repository", note: GITLAB_FREE }),
};

const pad = (n: number): string => " ".repeat(n);

function secretLines(s: Secret, w: number): string[] {
  const at = AT + s.name.length + 2;
  const head =
    s.name.length > NAME_MAX
      ? [...wrap(s.name, w - AT).map((line) => `${pad(AT)}${key(line)}`), ...wrap(s.what, w - AT - 2).map((line) => `${pad(AT + 2)}${line}`)]
      : wrap(s.what, w - at).map((line, i) => (i === 0 ? `${pad(AT)}${key(s.name)}  ${line}` : `${pad(at)}${line}`));
  const rows: [string, string | undefined][] = [["make", s.make], ["allow", s.allow], ["put in", s.putIn]];
  return [
    ...head,
    ...rows.flatMap(([label, text]) => wrap(text ?? "", w - AT - 2 - LABEL - 2).map((line, i) => `${pad(AT + 2)}${i === 0 ? dim(label.padEnd(LABEL)) : pad(LABEL)}  ${line}`)),
    ...wrap(s.note ?? "", w - AT - 2).map((line) => `${pad(AT + 2)}${dim(line)}`),
  ];
}

function stepLines(step: Step, n: number, w: number): string[] {
  const text = (t: string): string[] => wrap(t, w - AT).map((line) => `${pad(AT)}${line}`);
  const lines = ["", `    ${todo(String(n))}  ${bold(step.title)}`, ...text(step.path ?? "")];
  for (const s of step.secrets ?? []) lines.push("", ...secretLines(s, w));
  if (step.after !== undefined) lines.push("", ...text(step.after));
  if (step.paste !== undefined) lines.push("", ...step.paste.map((line) => `${pad(AT + 2)}${key(line)}`));
  return lines;
}

/** The three setup steps of the deploy flow, as omniqa init and omniqa doctor print them, wrapped to `w` columns (a pasted line is never wrapped). */
export function deploySetup(s: DeploySetup, w = width()): string {
  const ci = CI[s.ci];
  const from = FROM[s.deployFrom];
  const qa = s.qaRepo ?? "OWNER/REPO";
  const repo = s.product.repo;
  // The placeholder is explained as the curl shows it: url-encoded in a GitLab trigger url.
  const placeholder = s.qaRepo !== undefined ? [] : [s.ci === "gitlab" ? "OWNER%2FREPO is this project, url-encoded, once it has a remote" : "OWNER/REPO is this repository's path once it has a remote"];
  const steps: Step[] = [
    {
      title: ci.title,
      path: ci.place,
      secrets: [
        ...s.keyEnvs.map((name) => ({ name, what: "the model key, the one in .env" })),
        ...(ci.token ? [ci.token] : []),
        ...(s.otherEnvs.length > 0 ? [{ name: s.otherEnvs.join(", "), what: "the other names of .env.example (test accounts, device tokens)" }] : []),
        { name: s.tokenEnv, what: `only if ${repo} is private: OmniQA reads it with this token`, ...PRODUCT_TOKEN[s.product.host](repo) },
        {
          name: s.webhookEnv,
          what: "only for notifications: a Slack incoming webhook, one channel",
          make: "api.slack.com/apps → Create New App → Incoming Webhooks → Activate → Add New Webhook to Workspace → pick the channel → copy the URL",
        },
      ],
      after: ci.closing,
    },
    {
      title: "Let the product's deploy start the run here",
      secrets: [{ name: TRIGGER, what: `lets ${repo}'s deploy start the run in ${ci.here}`, ...ci.trigger(qa), putIn: from.putIn(repo) }],
      after: from.where(repo),
      paste: from.hook(ci.curl(s, qa)),
    },
    { title: "Try it", path: ci.tryIt(s) },
  ];
  const lines = [
    `  ${bold("Set up")}  ${dim("three steps; omniqa doctor prints them again")}`,
    ...placeholder.flatMap((text) => wrap(text, w - 2)).map((line) => `  ${dim(line)}`),
    ...steps.flatMap((step, i) => stepLines(step, i + 1, w)),
  ];
  return `${lines.join("\n")}\n`;
}
