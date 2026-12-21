import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { git, slugify, SUBMIT_TEXT, TAG, UNTAGGED, WRITE_JOB } from "@omniqa/core";

/** Where a CI host keeps the values its jobs read by name. */
export const SECRETS_PAGE = { github: "Settings → Secrets and variables → Actions", gitlab: "Settings → CI/CD → Variables" } as const;

/**
 * How a GitLab job pushes with GITLAB_TOKEN (its job token cannot): the push url names a user, oauth2, and no password, and
 * for that name git asks a helper that reads the token from the job's environment at the moment it pushes. Written into
 * the url, the token sat in .git/config on the runner and in every message that names the remote. The name is what keeps the
 * push the token's: a runner rewrites a url of its server that names no one into the job token's (the git config it
 * includes, as runner 19 does), so a push url without it went out with the job token and was refused. The helpers set
 * before this one are dropped for that name, a runner's own for the job token among them.
 */
export const GITLAB_PUSH = [
  '    - git remote set-url --push origin "https://oauth2@${CI_SERVER_HOST}/${CI_PROJECT_PATH}.git"',
  `    - git config "credential.https://oauth2@\${CI_SERVER_HOST}.helper" ''`,
  `    - git config --add "credential.https://oauth2@\${CI_SERVER_HOST}.helper" '!f() { echo "password=\${GITLAB_TOKEN}"; }; f'`,
].join("\n");

/** The one line of docs/install.md, the newest release's installer: OmniQA with its Bun, on a machine that has neither. */
export const INSTALL_LINE = "curl -fsSL https://github.com/iaros-iaros/omniqa/releases/latest/download/install.sh | sh";
/** What the head of a CI file says of that line. */
export const INSTALL_COMMENT = "The newest OmniQA (releases/download/v<version> in place of releases/latest/download holds CI on one).";
/** A GitHub job's steps that install OmniQA and its browser: one each, since the installer puts omniqa on the PATH of the steps after its own. A job that runs no test (the one that lists a tier's groups) takes OmniQA alone. */
export const GITHUB_INSTALL_OMNIQA = `      - run: ${INSTALL_LINE}`;
export const GITHUB_INSTALL = `${GITHUB_INSTALL_OMNIQA}\n      - run: omniqa install --with-deps`;
/** The image of a GitLab job, Ubuntu 26.04 with curl and git (the system of OmniQA's own image and of GitHub's runners), and the same install in its before_script, whose lines share a shell. */
export const GITLAB_IMAGE = "buildpack-deps:resolute-scm";
export const GITLAB_INSTALL_OMNIQA = `    - ${INSTALL_LINE}\n    - export PATH="$HOME/.omniqa/bin:$PATH"`;
export const GITLAB_INSTALL = `${GITLAB_INSTALL_OMNIQA}\n    - omniqa install --with-deps`;
/** A runner's tag as init takes one: a word a line of a CI file holds as it is. */
// ponytail: letters, digits, - _ and . only; a tag with another character, or one read from a variable, is written into the CI files by hand.
export const RUNNER_TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
/** The `tags:` of a GitLab job a runner takes, where the project named its runners' tags: a GitLab whose runners take no job without one never starts a job that names none. */
export const gitlabTags = (tags: string[] | undefined): string => (tags === undefined || tags.length === 0 ? "" : `  tags:\n${tags.map((tag) => `    - ${tag}\n`).join("")}`);

/** The GitHub workflows of the deploy flow, relative to the repository's top. */
export const DEPLOY_WORKFLOW = ".github/workflows/omniqa-deploy.yml";
export const WRITE_WORKFLOW = ".github/workflows/omniqa-write.yml";
/** The GitLab CI file of the project, where the deploy job and the manual write job live. */
export const GITLAB_CI = ".omniqa/ci/gitlab-ci.yml";
/** The tiers a CI file is written for, in the order their jobs are listed. */
export const CI_TIERS = ["dev", "prod"] as const;
/** The GitHub workflow of the tests, relative to the repository's top: it starts a workflow per tier and runs nothing itself. */
export const TEST_WORKFLOW = ".github/workflows/omniqa.yml";
/** A tier's GitHub workflow, a job per test type: called by TEST_WORKFLOW. */
export const tierWorkflow = (tier: (typeof CI_TIERS)[number]): string => `.github/workflows/omniqa-${tier}.yml`;
/** A tier's GitLab file, a job per test type, relative to the project: the child pipeline its trigger job in GITLAB_CI starts. */
export const tierCi = (tier: (typeof CI_TIERS)[number]): string => `.omniqa/ci/${tier}.yml`;

/** On GitLab, what the job of a group of a tier's e2e tests runs: the hidden job GROUP_JOB, in a file of the project. */
export const groupJobsFile = (tier: (typeof CI_TIERS)[number]): string => `.omniqa/ci/${tier}-e2e.yml`;
export const GROUP_JOB = ".e2e";
/** Where `omniqa test <tier> e2e --groups` leaves the pipeline of the groups' jobs in a GitLab job, relative to the project: the artifact the tier's e2e job starts it from. */
export const groupsPipelineFile = (tier: (typeof CI_TIERS)[number]): string => `test-results/omniqa-${tier}-e2e-groups.yml`;
/**
 * A group in a file's name (its report page in one file, its artifact on GitHub): a planner's tag without its @; any other
 * first tag, which a test written by hand may carry, as its words and a hash of it, so that no two groups share a name.
 */
export const groupSlug = (group: string): string => (group === UNTAGGED ? UNTAGGED : TAG.test(group) && group !== `@${UNTAGGED}` ? group.slice(1) : `${slugify(group) || "group"}-${createHash("sha256").update(group).digest("hex").slice(0, 8)}`);
/**
 * A group's job on GitLab: the group's name where it is a tag or `untagged`, else its name for files. A job's name is a key
 * of the pipeline's file: one that starts with a dot is no job there, and `pages` or `include` mean something else.
 */
export const groupJobName = (group: string): string => (group === UNTAGGED || /^@[\w-][\w.-]*$/.test(group) ? group : `group ${groupSlug(group)}`);
/** The page of the CI job a run is in, where its log, its summary and its artifacts are; undefined outside CI. */
export function jobUrl(env: NodeJS.ProcessEnv): string | undefined {
  if (env.GITHUB_ACTIONS === "true" && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID) return `${env.GITHUB_SERVER_URL || "https://github.com"}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  return env.CI_JOB_URL || undefined;
}

/**
 * The pull request the groups' jobs of one CI run share for what they healed, where the branch under test takes no push
 * (core's `persist`, `shared`): its branch carries the tier and the run's number, which every job of the run has (the
 * pipeline's on GitLab, the run's on GitHub Actions, where the tiers of a run share theirs). Undefined outside both.
 */
export function runRequest(env: NodeJS.ProcessEnv, tier: string): { branch: string; title: string } | undefined {
  const run = env.GITLAB_CI === "true" ? env.CI_PIPELINE_ID : env.GITHUB_ACTIONS === "true" ? env.GITHUB_RUN_ID : undefined;
  return run ? { branch: `omniqa/heals-${tier}-e2e-${run}`, title: `test: heals of the ${tier} e2e tests` } : undefined;
}

/**
 * The pipeline a GitLab tier's e2e job starts: a job for each group, each the hidden job of the project's own file with its
 * group in a variable. `dir` leads from the repository's top to the project (`qa/`, or nothing). A name is written as JSON,
 * which YAML reads as it is, and a $ twice: GitLab reads one in a variable's value as another variable.
 */
export function groupsPipeline(tier: (typeof CI_TIERS)[number], dir: string, groups: string[]): string {
  const jobs = groups.map((group) => `\n${JSON.stringify(groupJobName(group))}:\n  extends: ${GROUP_JOB}\n  variables:\n    OMNIQA_GROUP: ${JSON.stringify(group.replaceAll("$", "$$$$"))}\n`);
  return `# Written by omniqa test ${tier} e2e --groups: a job for each group of the ${tier} tier's e2e tests, each running what ${dir}${groupJobsFile(tier)} says.\ninclude:\n  - local: ${JSON.stringify(`/${dir}${groupJobsFile(tier)}`)}\n${jobs.join("")}`;
}

/**
 * Whether a job is set up: the GitHub workflow at the repository's top (where init puts it for a qa/ folder too), the GitLab job of that name in the project's CI file.
 * ponytail: the file or the name being there is the whole test; a workflow renamed, or kept under that name with another trigger, is not told apart. Read the trigger when a project is misled by it.
 */
async function jobThere(cwd: string, ci: "github" | "gitlab", workflow: string, job: string): Promise<boolean> {
  if (ci === "gitlab") return new RegExp(`^${job}:`, "m").test(await readFile(join(cwd, GITLAB_CI), "utf8").catch(() => ""));
  const top = await git(cwd, ["rev-parse", "--show-toplevel"]).catch(() => cwd);
  return existsSync(join(top, workflow));
}

/** The job the product's deploy pipeline starts (`omniqa sync --suite`). */
export const hasDeployJob = (cwd: string, ci: "github" | "gitlab"): Promise<boolean> => jobThere(cwd, ci, DEPLOY_WORKFLOW, "omniqa deploy");
/** The job that writes the tests chosen on a pull request (`omniqa write --selected`). */
export const hasWriteJob = (cwd: string, ci: "github" | "gitlab"): Promise<boolean> => jobThere(cwd, ci, WRITE_WORKFLOW, WRITE_JOB);

/** Where the project sits in its repository, as init's RepoPlace: `dir` leads from the repository root to the project ("" when they coincide). */
interface Place {
  dir: string;
}

/**
 * The GitHub workflow that writes the chosen tests: it runs for the edit that ticked the last box (a person's edit starts a
 * workflow; the job's own rewrite of the description, made with GITHUB_TOKEN, starts none), on a pull request from an omniqa/
 * branch of this repository, and checks out that branch, since the default is the merge commit, which cannot be pushed.
 */
export function writeWorkflow(place: Place, secretNames: string[]): string {
  const dir = place.dir === "" ? "" : `${place.dir}/`;
  const ticked = `- [x] ${SUBMIT_TEXT}`;
  return `# OmniQA: the tests you choose on a pull request. After a product deploy that adds functionality no test covers, the pull
# request OmniQA opens starts with the proposed tests as a list of boxes. Untick what you do not want and tick the last box,
# "Write the selected tests": this workflow writes the chosen tests into that pull request and marks the others skipped in
# tests/plan.md, so they are not proposed again; the list is then replaced by what became of each. It runs once per tick, for
# pull requests from an omniqa/ branch of this repository only. A failed run keeps its screenshots, report and transcripts
# as the omniqa-write-results artifact. ${INSTALL_COMMENT}
name: omniqa write
on:
  pull_request:
    types: [edited]
permissions:
  contents: write
  pull-requests: write
jobs:
  write:
    if: >-
      startsWith(github.head_ref, 'omniqa/') && github.event.pull_request.head.repo.full_name == github.repository
      && contains(github.event.pull_request.body, '${ticked}')
      && !contains(github.event.changes.body.from, '${ticked}')
    concurrency:
      group: omniqa-write-\${{ github.event.pull_request.number }}
    runs-on: ubuntu-latest
${place.dir === "" ? "" : `    defaults:\n      run:\n        working-directory: ${place.dir}\n`}    steps:
      - uses: actions/checkout@v7
        with:
          ref: \${{ github.head_ref }}
${GITHUB_INSTALL}
      - run: omniqa write --selected
        env:
${secretNames.map((n) => `          ${n}: \${{ secrets.${n} }}\n`).join("")}          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
      - if: failure()
        uses: actions/upload-artifact@v7
        with:
          name: omniqa-write-results
          path: |
            ${dir}test-results
            ${dir}.omniqa/runs
          if-no-files-found: ignore
`;
}

/** The GitLab job that writes the chosen tests: manual, in the pipeline of a merge request from an omniqa/ branch; GitLab starts no pipeline on an edited description, so its play button is the submit. */
export function writeJobGitlab(place: Place, tags?: string[]): string {
  const dir = place.dir === "" ? "" : `${place.dir}/`;
  return `# The tests you choose on a merge request. After a product deploy that adds functionality no test covers, the merge request
# OmniQA opens starts with the proposed tests as a list of boxes. Untick what you do not want, then play this job in the
# merge request's pipeline: it writes the chosen tests into that merge request through GITLAB_TOKEN and marks the others
# skipped in tests/plan.md, so they are not proposed again; the list is then replaced by what became of each.
${WRITE_JOB}:
  image: ${GITLAB_IMAGE}
${gitlabTags(tags)}  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event" && $CI_MERGE_REQUEST_SOURCE_BRANCH_NAME =~ /^omniqa\\//
      when: manual
      allow_failure: true
  before_script:
    # the branch itself: a merged results pipeline checks out the merge commit, which must not be pushed
    - git fetch origin "$CI_MERGE_REQUEST_SOURCE_BRANCH_NAME" && git checkout -B "$CI_MERGE_REQUEST_SOURCE_BRANCH_NAME" FETCH_HEAD
${GITLAB_PUSH}
${GITLAB_INSTALL}
  script:
${place.dir === "" ? "" : `    - cd ${place.dir}\n`}    - omniqa write --selected
  artifacts:
    when: on_failure
    paths:
      - ${dir}test-results
      - ${dir}.omniqa/runs
`;
}
