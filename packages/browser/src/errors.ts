/** Playwright's name for a deadline that passed: `${api}: Timeout ${ms}ms exceeded.` with the call log below it. */
export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

/** The error of a call after its page, context or browser closed; Playwright's words, which callers match on `closed`. */
export function closedError(api: string): Error {
  return new Error(`${api}: Target page, context or browser has been closed`);
}

/** Why an input reached no page, as a click and a key press say it. */
export const INPUT_HELD = "its input is held (a prompt of the browser's own does that: one a link to another application opens, one a request's sign-in asks for)";

/** `work` within `ms` (0 or undefined: no deadline); past it, a TimeoutError naming the api, with the log lines as Playwright prints them. */
export function withTimeout<T>(work: Promise<T>, ms: number | undefined, api: string, log: () => string[] = () => []): Promise<T> {
  return expireAt(work, new Deadline(ms), api, log);
}

/** `work` until `deadline` passes; past it, a TimeoutError naming the api and the whole budget, with the log lines. Several phases of one call share one deadline this way. */
export function expireAt<T>(work: Promise<T>, deadline: Deadline, api: string, log: () => string[] = () => []): Promise<T> {
  if (deadline.at === undefined) return work;
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(`${api}: Timeout ${deadline.ms}ms exceeded.${callLog(log())}`)), deadline.remaining);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

export function callLog(lines: string[]): string {
  return lines.length === 0 ? "" : `\nCall log:\n${lines.map((l) => `  - ${l}`).join("\n")}\n`;
}

/** The moment an operation gives up (undefined: never), for loops that poll: they stop when it passed, with the same TimeoutError the race would raise. */
export class Deadline {
  /** The whole budget, what the timeout names; undefined for no deadline. */
  readonly ms: number | undefined;
  readonly at: number | undefined;
  constructor(ms: number | undefined) {
    this.ms = ms === undefined || ms <= 0 ? undefined : ms;
    this.at = this.ms === undefined ? undefined : Date.now() + this.ms;
  }

  get passed(): boolean {
    return this.at !== undefined && Date.now() >= this.at;
  }

  /** The milliseconds left (at least 1), or undefined for no deadline. */
  get remaining(): number | undefined {
    return this.at === undefined ? undefined : Math.max(1, this.at - Date.now());
  }
}

/** Errors a retry loop takes as "try again": the page navigated or the element went away between two calls. */
export function isRetryable(err: unknown): boolean {
  const message = (err as Error).message ?? "";
  return /Execution context was destroyed|Cannot find context with specified id|same JavaScript world|Could not find object with given id|Node is detached from document|Node does not have a layout object|Frame was detached/.test(message);
}
