import { createHash } from "node:crypto";
import { commitAndPush, MAX_PATCH, parseRemote, remoteUrl, type ChangeFile, type ChangeSource, type GitHost, type ParsedChange } from "@omniqa/core";

export interface GitLabOptions {
  /** The GitLab instance. Default: a GitLab job's own server, else https://gitlab.com (`gitlabUrl`). */
  url?: string;
  /** Name of the environment variable holding the token. Default GITLAB_TOKEN. */
  tokenEnv?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function optionalString(path: string, v: unknown): string | undefined {
  if (v !== undefined && typeof v !== "string") throw new Error(`${path} must be a string`);
  return v as string | undefined;
}

/**
 * The address of the GitLab a project is on, where its config names none (`gitHosts.gitlab.url`): a GitLab job's own server
 * for a `remote` (the project's git url) on it or for none, else the remote's host where its name says GitLab, else
 * gitlab.com. So the token of a project on a GitLab of its own is not sent to gitlab.com.
 * ponytail: a remote's host is taken as https on its default port, and one whose name does not say GitLab is known in its
 * own job alone. Another port, a path under the host or such a name outside a job is the config's url to give.
 */
export function gitlabUrl(env: NodeJS.ProcessEnv, remote?: string): string {
  const host = remote === undefined ? undefined : parseRemote(remote)?.host.toLowerCase();
  const job = env.GITLAB_CI === "true" && env.CI_SERVER_URL ? env.CI_SERVER_URL.replace(/\/+$/, "") : undefined;
  if (job !== undefined && (host === undefined || host === URL.parse(job)?.hostname)) return job;
  return host?.includes("gitlab") === true ? `https://${host}` : (job ?? "https://gitlab.com");
}

function options(raw: unknown, section: string, env: NodeJS.ProcessEnv): Required<GitLabOptions> {
  const o = isRecord(raw) ? raw : {};
  return { url: (optionalString(`${section}.url`, o.url) ?? gitlabUrl(env)).replace(/\/+$/, ""), tokenEnv: optionalString(`${section}.tokenEnv`, o.tokenEnv) ?? "GITLAB_TOKEN" };
}

/** `https://gitlab.x.dev/g/s/p/-/merge_requests/7` → the project path g/s/p and iid 7. */
export function parseMergeRequestUrl(url: string): { project: string; iid: number } | undefined {
  const m = /^https?:\/\/[^/]+\/(.+?)\/-\/merge_requests\/(\d+)(?:[/?#].*)?$/.exec(url);
  return m === null ? undefined : { project: m[1] as string, iid: Number(m[2]) };
}

interface Change {
  old_path: string;
  new_path: string;
  diff: string;
  new_file: boolean;
  deleted_file: boolean;
}

/** GitLab returns one hunk set per file; stitch them into the unified diff format GitHub serves directly. */
export function unifiedDiff(changes: Change[]): string {
  return changes
    .map((c) => `diff --git a/${c.old_path} b/${c.new_path}\n--- ${c.new_file ? "/dev/null" : `a/${c.old_path}`}\n+++ ${c.deleted_file ? "/dev/null" : `b/${c.new_path}`}\n${c.diff.endsWith("\n") ? c.diff : `${c.diff}\n`}`)
    .join("");
}

/** The url-encoded project path from the origin remote of a work tree. */
async function projectOf(repoDir: string): Promise<string> {
  const remote = parseRemote((await remoteUrl(repoDir)) ?? "");
  if (remote === undefined) throw new Error(`cannot tell the GitLab project: ${repoDir} has no origin remote`);
  return encodeURIComponent(remote.path);
}

/** One REST client per adapter: the token is read from `env` at call time and never logged. */
function client(o: Required<GitLabOptions>, role: string, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch) {
  const api = `${o.url}/api/v4`;
  return async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const token = env[o.tokenEnv];
    if (!token) throw new Error(`${o.tokenEnv} is not set; the gitlab ${role} needs it`);
    const headers: Record<string, string> = { "private-token": token, accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await fetchImpl(`${api}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!response.ok) throw new Error(`gitlab answered HTTP ${response.status} for ${method} ${path}: ${(await response.text()).slice(0, 300)}`);
    return response.json() as Promise<T>;
  };
}

const firstLine = (s: string | undefined): string | undefined => s?.split("\n")[0]?.trim() || undefined;
const compact = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
const hunks = (diff: string | undefined): string | undefined => (diff === undefined || diff === "" ? undefined : `${diff.replace(/\n$/, "")}\n`.slice(0, MAX_PATCH));
const changeFile = (c: Change & { renamed_file?: boolean }): ChangeFile => compact<ChangeFile>({ path: c.new_path, status: c.new_file ? "added" : c.deleted_file ? "removed" : c.renamed_file === true ? "renamed" : "modified", from: c.renamed_file === true ? c.old_path : undefined, patch: hunks(c.diff) });

/** The fields of the v4 answers the change source reads; see docs.gitlab.com/api. */
interface Compare { web_url?: string; commits?: { id: string; title?: string; message?: string }[]; diffs?: (Change & { renamed_file?: boolean })[] }
interface ReleaseRow { tag_name: string; name?: string | null; released_at?: string | null }
/** The release page: GitLab names it under a key oxlint's naming rule objects to. */
const releaseUrl = (r: ReleaseRow): string => (r as unknown as Record<string, { self?: string } | undefined>)["_links"]?.self ?? "";
const project = (repo: string) => `/projects/${encodeURIComponent(repo)}`;
interface MergeRow { iid: number; title?: string; web_url?: string; merged_at?: string | null; merge_commit_sha?: string | null; sha?: string; target_branch?: string }

/** The GitLab git host: merge requests over the v4 API with global fetch, commits through core's git layer; the change source of the product project (compare, releases, merged merge requests, the branch head). */
export function createGitLab(raw: unknown, env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = globalThis.fetch, wait: (ms: number) => Promise<unknown> = (ms) => new Promise((done) => setTimeout(done, ms))): GitHost & ChangeSource {
  const call = client(options(raw, "gitHosts.gitlab", env), "git host", env, fetchImpl);
  return {
    name: "gitlab",
    async fetchPullRequest(mrUrl) {
      const mr = parseMergeRequestUrl(mrUrl);
      if (mr === undefined) throw new Error(`not a GitLab merge request url: ${mrUrl}`);
      const path = `/projects/${encodeURIComponent(mr.project)}/merge_requests/${mr.iid}`;
      const data = await call<{ web_url: string; source_branch: string; target_branch: string }>("GET", path);
      const changes = await call<Change[]>("GET", `${path}/diffs`);
      return { url: data.web_url, branch: data.source_branch, base: data.target_branch, diff: unifiedDiff(changes) };
    },
    commit: (o) => commitAndPush({ ...o, env }),
    async openPullRequest(o) {
      const path = `/projects/${await projectOf(o.repoDir)}/merge_requests`;
      const ask = () => call<{ web_url: string }>("POST", path, { source_branch: o.branch, target_branch: o.base, title: o.title, description: o.body }).catch((e: Error) => e);
      // GitLab answers a push before the branch is there for its API, and refuses a merge request asked in that moment
      // ("source_branch does not exist"): asked again, with a wait before each.
      // ponytail: five asks over seven and a half seconds; a GitLab that takes longer refuses as before, with the branch pushed.
      let data = await ask();
      for (const ms of [500, 1000, 2000, 4000]) {
        if (!(data instanceof Error) || !/HTTP 400 .*source_branch.*does not exist/.test(data.message)) break;
        await wait(ms);
        data = await ask();
      }
      if (data instanceof Error) throw data;
      return { url: data.web_url, branch: o.branch, base: o.base, diff: "" };
    },
    async findPullRequest(o) {
      const [mr] = await call<{ web_url: string; description?: string | null }[]>("GET", `/projects/${await projectOf(o.repoDir)}/merge_requests?state=opened&source_branch=${encodeURIComponent(o.branch)}&per_page=1`);
      return mr === undefined ? undefined : { url: mr.web_url, body: mr.description ?? "" };
    },
    async updatePullRequest(o) {
      const mr = parseMergeRequestUrl(o.url);
      if (mr === undefined) throw new Error(`not a GitLab merge request url: ${o.url}`);
      await call("PUT", `/projects/${encodeURIComponent(mr.project)}/merge_requests/${mr.iid}`, { description: o.body, ...(o.title === undefined ? {} : { title: o.title }) });
    },
    async compare(repo, base, head) {
      const c = await call<Compare>("GET", `${project(repo)}/repository/compare?from=${encodeURIComponent(base)}&to=${encodeURIComponent(head)}`);
      return compact({ url: c.web_url, commits: (c.commits ?? []).map((x) => ({ sha: x.id, title: x.title ?? firstLine(x.message) ?? "" })), files: (c.diffs ?? []).map(changeFile) });
    },
    async releases(repo, since) {
      const rows = await call<ReleaseRow[]>("GET", `${project(repo)}/releases?per_page=50`);
      return rows.filter((r) => typeof r.released_at === "string" && r.released_at >= since).map((r) => ({ tag: r.tag_name, name: r.name || r.tag_name, at: r.released_at as string, url: releaseUrl(r) }));
    },
    async mergedRequests(repo, branch, since) {
      const rows = await call<MergeRow[]>("GET", `${project(repo)}/merge_requests?state=merged&target_branch=${encodeURIComponent(branch)}&updated_after=${encodeURIComponent(since)}&order_by=updated_at&sort=desc&per_page=50`);
      return rows.filter((m) => typeof m.merged_at === "string" && m.merged_at >= since).map((m) => ({ number: m.iid, title: m.title ?? "", url: m.web_url ?? "", mergedAt: m.merged_at as string, sha: m.merge_commit_sha ?? m.sha ?? "", base: m.target_branch ?? branch }));
    },
    async branchHead(repo, branch) {
      const b = await call<{ commit: { id: string; title?: string; message?: string } }>("GET", `${project(repo)}/repository/branches/${encodeURIComponent(branch)}`);
      return { sha: b.commit.id, title: b.commit.title ?? firstLine(b.commit.message) ?? "" };
    },
  };
}

/** The fields of a GitLab webhook delivery this parser reads; see docs.gitlab.com/user/project/integrations/webhook_events. */
interface GitLabDelivery {
  object_kind?: string;
  action?: string;
  ref?: string;
  before?: string;
  after?: string;
  name?: string;
  tag?: string;
  url?: string;
  project?: { path_with_namespace?: string; web_url?: string };
  commits?: { title?: string; message?: string }[];
  object_attributes?: { action?: string; title?: string; url?: string; target_branch?: string; merge_commit_sha?: string | null; last_commit?: { id?: string } };
}

/** One webhook delivery → a ChangeEvent: `Push Hook` (any ref; serve filters the branch), `Release Hook` created or updated, `Merge Request Hook` merged. Throws SyntaxError on a non-JSON body. */
export function parseChangeEvent(headers: Record<string, string | undefined>, body: string): ParsedChange {
  const event = headers["x-gitlab-event"];
  const eventId = headers["x-gitlab-event-uuid"] ?? createHash("sha256").update(body).digest("hex");
  const d = JSON.parse(body) as GitLabDelivery;
  if (event !== "Push Hook" && event !== "Release Hook" && event !== "Merge Request Hook") return { ignored: event ?? "unnamed event" };
  const repo = d.project?.path_with_namespace;
  if (typeof repo !== "string") return { ignored: "no project in the payload" };
  const base = { host: "gitlab" as const, repo };
  if (event === "Release Hook" && d.action === "delete") return { ignored: "release delete" };
  switch (event) {
    case "Push Hook": {
      const last = d.commits?.at(-1);
      const url = d.project?.web_url === undefined || d.before === undefined || d.after === undefined ? undefined : `${d.project.web_url}/-/compare/${d.before}...${d.after}`;
      return { eventId, event: compact({ ...base, kind: "push", before: d.before, after: d.after, ref: d.ref, title: firstLine(last?.title ?? last?.message), url }) };
    }
    case "Merge Request Hook": {
      const mr = d.object_attributes;
      if (mr?.action !== "merge") return { ignored: `merge request ${mr?.action ?? "event"}` };
      return { eventId, event: compact({ ...base, kind: "merge", after: mr.merge_commit_sha ?? mr.last_commit?.id, ref: mr.target_branch === undefined ? undefined : `refs/heads/${mr.target_branch}`, title: mr.title, url: mr.url }) };
    }
    default:
      return { eventId, event: compact({ ...base, kind: "release", ref: d.tag === undefined ? undefined : `refs/tags/${d.tag}`, title: d.name || d.tag, url: d.url }) };
  }
}
