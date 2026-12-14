import { createHash } from "node:crypto";
import { commitAndPush, MAX_PATCH, parseRemote, remoteUrl, type ChangeFile, type ChangeSource, type GitHost, type ParsedChange } from "@omniqa/core";

export interface GitHubOptions {
  /** The web host; the API is derived from it. Default https://github.com. */
  url?: string;
  /** Name of the environment variable holding the token. Default GITHUB_TOKEN. */
  tokenEnv?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function optionalString(path: string, v: unknown): string | undefined {
  if (v !== undefined && typeof v !== "string") throw new Error(`${path} must be a string`);
  return v as string | undefined;
}

function options(raw: unknown, section: string): Required<GitHubOptions> {
  const o = isRecord(raw) ? raw : {};
  return { url: (optionalString(`${section}.url`, o.url) ?? "https://github.com").replace(/\/+$/, ""), tokenEnv: optionalString(`${section}.tokenEnv`, o.tokenEnv) ?? "GITHUB_TOKEN" };
}

/** `https://github.com/o/r/pull/12` → o/r and 12. */
export function parsePullUrl(url: string): { repo: string; number: number } | undefined {
  const m = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/(\d+)(?:[/?#].*)?$/.exec(url);
  return m === null ? undefined : { repo: m[1] as string, number: Number(m[2]) };
}

const JSON_ACCEPT = "application/vnd.github+json";

/** owner/repo from the origin remote of a work tree. */
async function repoOf(repoDir: string): Promise<string> {
  const remote = parseRemote((await remoteUrl(repoDir)) ?? "");
  if (remote === undefined) throw new Error(`cannot tell the GitHub repository: ${repoDir} has no origin remote`);
  return remote.path;
}

/** One REST client per adapter: the token is read from `env` at call time and never logged. */
function client(o: Required<GitHubOptions>, role: string, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch) {
  const api = o.url === "https://github.com" ? "https://api.github.com" : `${o.url}/api/v3`;
  return async function call<T>(method: string, path: string, body?: unknown, accept = JSON_ACCEPT): Promise<T> {
    const token = env[o.tokenEnv];
    if (!token) throw new Error(`${o.tokenEnv} is not set; the github ${role} needs it`);
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept, "user-agent": "omniqa" };
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await fetchImpl(`${api}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!response.ok) throw new Error(`github answered HTTP ${response.status} for ${method} ${path}: ${(await response.text()).slice(0, 300)}`);
    return (accept === JSON_ACCEPT ? response.json() : response.text()) as Promise<T>;
  };
}

const firstLine = (s: string | undefined | null): string | undefined => s?.split("\n")[0]?.trim() || undefined;
const compact = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
const FILE_STATUS: Record<string, ChangeFile["status"]> = { added: "added", copied: "added", removed: "removed", renamed: "renamed" };
/** A hunk set as the host gives it, with a final newline, capped. */
const hunks = (patch: string | undefined): string | undefined => (patch === undefined || patch === "" ? undefined : `${patch.replace(/\n$/, "")}\n`.slice(0, MAX_PATCH));

/** The fields of the REST answers the change source reads; see docs.github.com/rest. */
interface Compare { html_url?: string; commits?: { sha: string; commit?: { message?: string } }[]; files?: { filename: string; status?: string; previous_filename?: string; patch?: string }[] }
interface ReleaseRow { tag_name: string; name?: string | null; html_url?: string; published_at?: string | null; draft?: boolean }
interface PullRow { number: number; title?: string; html_url?: string; merged_at?: string | null; merge_commit_sha?: string | null; head?: { sha?: string }; base?: { ref?: string } }

/** The GitHub git host: pull requests over the REST API with global fetch, commits through core's git layer; the change source of the product repository (compare, releases, merged pull requests, the branch head). */
export function createGitHub(raw: unknown, env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = globalThis.fetch): GitHost & ChangeSource {
  const opts = options(raw, "gitHosts.github");
  const call = client(opts, "git host", env, fetchImpl);
  return {
    name: "github",
    async fetchPullRequest(prUrl) {
      const pull = parsePullUrl(prUrl);
      if (pull === undefined) throw new Error(`not a GitHub pull request url: ${prUrl}`);
      const path = `/repos/${pull.repo}/pulls/${pull.number}`;
      const data = await call<{ html_url: string; head: { ref: string }; base: { ref: string } }>("GET", path);
      const diff = await call<string>("GET", path, undefined, "application/vnd.github.diff");
      return { url: data.html_url, branch: data.head.ref, base: data.base.ref, diff };
    },
    commit: (o) => commitAndPush({ ...o, env }),
    async openPullRequest(o) {
      const repo = await repoOf(o.repoDir);
      try {
        const data = await call<{ html_url: string }>("POST", `/repos/${repo}/pulls`, { title: o.title, head: o.branch, base: o.base, body: o.body });
        return { url: data.html_url, branch: o.branch, base: o.base, diff: "" };
      } catch (e) {
        // The repository setting "Allow GitHub Actions to create and approve pull requests" is off by default, and the workflow's pull-requests: write cannot override it.
        if (/^github answered HTTP 403 .*not permitted to create or approve pull requests/.test((e as Error).message)) throw new Error(`GitHub Actions is not permitted to create pull requests in ${repo}: allow it under Settings → Actions → General → Workflow permissions, or set gitHosts.github.tokenEnv to a personal access token, or open this one by hand at ${opts.url}/${repo}/compare/${o.base}...${o.branch}?expand=1`, { cause: e });
        throw e;
      }
    },
    async findPullRequest(o) {
      const repo = await repoOf(o.repoDir);
      // GitHub answers every open pull request when it cannot read the head filter, so the branch is checked again here
      const pulls = await call<{ html_url: string; body?: string | null; head?: { ref?: string } }[]>("GET", `/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${repo.split("/")[0]}:${o.branch}`)}`);
      const pull = pulls.find((p) => p.head?.ref === o.branch);
      return pull === undefined ? undefined : { url: pull.html_url, body: pull.body ?? "" };
    },
    async updatePullRequest(o) {
      const pull = parsePullUrl(o.url);
      if (pull === undefined) throw new Error(`not a GitHub pull request url: ${o.url}`);
      await call("PATCH", `/repos/${pull.repo}/pulls/${pull.number}`, { body: o.body, ...(o.title === undefined ? {} : { title: o.title }) });
    },
    async compare(repo, base, head) {
      // ponytail: one page of files (GitHub lists 300 at most); a change set beyond that reads as its first 300 files.
      const c = await call<Compare>("GET", `/repos/${repo}/compare/${base}...${head}`);
      const files = (c.files ?? []).map((f) => compact<ChangeFile>({ path: f.filename, status: FILE_STATUS[f.status ?? ""] ?? "modified", from: f.status === "renamed" ? f.previous_filename : undefined, patch: hunks(f.patch) }));
      return compact({ url: c.html_url, commits: (c.commits ?? []).map((x) => ({ sha: x.sha, title: firstLine(x.commit?.message) ?? "" })), files });
    },
    async releases(repo, since) {
      const rows = await call<ReleaseRow[]>("GET", `/repos/${repo}/releases?per_page=50`);
      return rows.filter((r) => r.draft !== true && typeof r.published_at === "string" && r.published_at >= since).map((r) => ({ tag: r.tag_name, name: r.name || r.tag_name, at: r.published_at as string, url: r.html_url ?? "" }));
    },
    async mergedRequests(repo, branch, since) {
      const rows = await call<PullRow[]>("GET", `/repos/${repo}/pulls?state=closed&base=${encodeURIComponent(branch)}&sort=updated&direction=desc&per_page=50`);
      return rows.filter((p) => typeof p.merged_at === "string" && p.merged_at >= since).map((p) => ({ number: p.number, title: p.title ?? "", url: p.html_url ?? "", mergedAt: p.merged_at as string, sha: p.merge_commit_sha ?? p.head?.sha ?? "", base: p.base?.ref ?? branch }));
    },
    async branchHead(repo, branch) {
      const b = await call<{ commit: { sha: string; commit?: { message?: string } } }>("GET", `/repos/${repo}/branches/${encodeURIComponent(branch)}`);
      return { sha: b.commit.sha, title: firstLine(b.commit.commit?.message) ?? "" };
    },
  };
}

/** The fields of a GitHub webhook delivery this parser reads; see docs.github.com/webhooks/webhook-events-and-payloads. */
interface GitHubDelivery {
  action?: string;
  ref?: string;
  before?: string;
  after?: string;
  compare?: string;
  repository?: { full_name?: string };
  head_commit?: { message?: string } | null;
  release?: { tag_name?: string; name?: string | null; html_url?: string };
  pull_request?: { merged?: boolean; title?: string; html_url?: string; merge_commit_sha?: string | null; base?: { ref?: string; sha?: string } };
}

/** One webhook delivery → a ChangeEvent: `push` (any ref; serve filters the branch), `release` published, `pull_request` closed and merged. Throws SyntaxError on a non-JSON body. */
export function parseChangeEvent(headers: Record<string, string | undefined>, body: string): ParsedChange {
  const event = headers["x-github-event"];
  const eventId = headers["x-github-delivery"] ?? createHash("sha256").update(body).digest("hex");
  const d = JSON.parse(body) as GitHubDelivery;
  if (event !== "push" && event !== "release" && event !== "pull_request") return { ignored: `${event ?? "unnamed"} event` };
  const repo = d.repository?.full_name;
  if (typeof repo !== "string") return { ignored: "no repository in the payload" };
  const base = { host: "github" as const, repo };
  switch (event) {
    case "push":
      return { eventId, event: compact({ ...base, kind: "push", before: d.before, after: d.after, ref: d.ref, title: firstLine(d.head_commit?.message), url: d.compare }) };
    case "release":
      if (d.action !== "published") return { ignored: `release ${d.action ?? "event"}` };
      return { eventId, event: compact({ ...base, kind: "release", ref: d.release?.tag_name === undefined ? undefined : `refs/tags/${d.release.tag_name}`, title: d.release?.name || d.release?.tag_name, url: d.release?.html_url }) };
    default: {
      const pr = d.pull_request;
      if (d.action !== "closed") return { ignored: `pull_request ${d.action ?? "event"}` };
      if (pr?.merged !== true) return { ignored: "pull_request closed without a merge" };
      return { eventId, event: compact({ ...base, kind: "merge", before: pr.base?.sha, after: pr.merge_commit_sha ?? undefined, ref: pr.base?.ref === undefined ? undefined : `refs/heads/${pr.base.ref}`, title: pr.title, url: pr.html_url }) };
    }
  }
}
