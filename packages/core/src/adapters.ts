/** Contracts implemented by the git-host packages. Types only; implementations live in @omniqa/github and @omniqa/gitlab. */

export interface PullRequest {
  url: string;
  branch: string;
  base: string;
  diff: string;
}

export interface GitHost {
  readonly name: string;
  fetchPullRequest(url: string): Promise<PullRequest>;
  /** Commit and push the given paths on `branch`. Resolves to the commit sha. */
  commit(opts: { repoDir: string; branch: string; paths: string[]; message: string }): Promise<string>;
  openPullRequest(opts: { repoDir: string; branch: string; base: string; title: string; body: string }): Promise<PullRequest>;
  /** The open pull request from `branch` in the repository behind the origin remote, with its description; undefined when there is none. */
  findPullRequest(opts: { repoDir: string; branch: string }): Promise<{ url: string; body: string } | undefined>;
  /** Replace a pull request's description. */
  updatePullRequest(opts: { url: string; body: string; title?: string }): Promise<void>;
}

/** A change on the product's repository as a git host reports it: what `omniqa serve` queues and the changelog pipeline syncs from. */
export interface ChangeEvent {
  host: "github" | "gitlab";
  /** owner/repo on GitHub, the namespaced project path on GitLab. */
  repo: string;
  kind: "push" | "release" | "merge";
  /** push: the commits before and after; merge: the base branch head (GitHub only) and the merge commit. */
  before?: string;
  after?: string;
  /** refs/heads/<branch> pushed to or merged into, refs/tags/<tag> released. */
  ref?: string;
  /** The head commit's first line, the release name or the merge request title. */
  title?: string;
  /** The compare page, the release page or the merge request page. */
  url?: string;
}

/** What a webhook parser makes of one delivery: the event with the vendor's delivery id, or why it was ignored. */
export type ParsedChange = { event: ChangeEvent; eventId: string } | { ignored: string };

/** One file of a change set, as `git diff --name-status` or a host's compare names it. */
export interface ChangeFile {
  path: string;
  status: "added" | "modified" | "removed" | "renamed";
  /** renamed: the old path. */
  from?: string;
  /** The file's hunks (a unified diff from its first `@@`), capped at MAX_PATCH; absent when the source gave none (a pure rename). */
  patch?: string;
}

export interface ChangeCommit {
  sha: string;
  /** The first line of the message. */
  title: string;
}

/** What the changelog pipeline syncs from: the files and commits between two revisions of a product repository. */
export interface ChangeSet {
  host: "github" | "gitlab" | "local";
  /** owner/repo, group/project, or the local repository's directory name. */
  repo: string;
  kind: "push" | "release" | "merge" | "manual" | "poll";
  before: string;
  after: string;
  ref?: string;
  title?: string;
  url?: string;
  files: ChangeFile[];
  /** Oldest first. */
  commits: ChangeCommit[];
}

export interface Release {
  tag: string;
  name: string;
  at: string;
  url: string;
}

export interface MergedRequest {
  number: number;
  title: string;
  url: string;
  mergedAt: string;
  /** The merge commit, else the head commit. */
  sha: string;
  base: string;
}

/** What a git host answers about a product repository (owner/repo on GitHub, group/project on GitLab); read-only. */
export interface ChangeSource {
  compare(repo: string, base: string, head: string): Promise<{ files: ChangeFile[]; commits: ChangeCommit[]; url?: string }>;
  /** Releases published at or after `since` (an ISO time), newest first. */
  releases(repo: string, since: string): Promise<Release[]>;
  /** Pull or merge requests merged into `branch` at or after `since`, newest first. */
  mergedRequests(repo: string, branch: string, since: string): Promise<MergedRequest[]>;
  branchHead(repo: string, branch: string): Promise<ChangeCommit>;
}
