import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { extname, join } from "node:path";
import { parseArgs } from "node:util";
import { secretMatches, VISUAL_DIR } from "@omniqa/core";
import { notPng } from "@omniqa/web";
import { posix } from "../devices.ts";
import { dim, key } from "../ui.ts";
import { TOKEN_PLACEHOLDER } from "../visual-report.ts";
import type { VisualRunFile } from "../visual.ts";
import { openInBrowser } from "./plan-review.ts";

const USAGE = `omniqa visual report [--env <name>] [--project <name>] [--port <n>]

  Serves .omniqa/visual/ on 127.0.0.1 and opens the latest visual run's report of each project in your browser. Accept and
  Accept selected replace a changed page's baseline with its capture from that run; a page a later run captured again, or a
  run older than a week, is refused, and its row says why. Ctrl-C stops it.

  --env <name>      Only this environment's reports (default: every environment's)
  --project <name>  Only this project's reports (repeatable; default: every project's)
  --port <n>        The port to listen on (default: a free one)
`;

const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".json": "application/json" };
/** A folder or file name as it sits on disk: never a way out of it. */
const plainName = (s: string): boolean => s !== "" && s !== "." && s !== ".." && !/[/\\\0]/.test(s);

/** A folder's names in order; none for a folder that is not there. */
function list(dir: string): string[] {
  try {
    return readdirSync(dir).toSorted();
  } catch {
    return [];
  }
}

/** The newest run with a report of each project, its environment and project as their folders on disk name them. */
export function latestReports(cwd: string, o: { env?: string; projects?: string[] } = {}): { environment: string; project: string; run: string }[] {
  const root = join(cwd, VISUAL_DIR);
  return list(root).flatMap((environment) =>
    o.env !== undefined && environment !== encodeURIComponent(o.env)
      ? []
      : list(join(root, environment)).flatMap((project) => {
          if (o.projects !== undefined && o.projects.length > 0 && !o.projects.some((p) => encodeURIComponent(p) === project)) return [];
          const run = list(join(root, environment, project, "runs")).findLast((r) => list(join(root, environment, project, "runs", r)).includes("report.html"));
          return run === undefined ? [] : [{ environment, project, run }];
        }),
  );
}

const refused = (status: number, message: string): { status: number; body: Record<string, string> } => ({ status, body: { status: "error", message } });

/** Accept: the capture of `slug` in a run becomes its baseline, unless the run is gone, the page was captured again since or the capture is no PNG. */
async function accept(projectDir: string, run: string, slug: string | null): Promise<{ status: number; body: Record<string, string> }> {
  let file: VisualRunFile;
  try {
    file = JSON.parse(await readFile(join(projectDir, "runs", run, "results.json"), "utf8")) as VisualRunFile;
  } catch {
    return refused(409, `No current capture for ${slug ?? "this page"} — runs are kept 7 days. Re-run the tests and accept from the fresh report.`);
  }
  if (slug === null || !file.results.some((r) => r.slug === slug && r.status === "FAIL")) return refused(400, "Invalid or missing slug");
  let capture: Buffer;
  try {
    capture = await readFile(join(projectDir, "runs", run, `${slug}.png`));
  } catch {
    return refused(409, "The page was re-captured by a later run, AFTER this report was generated — the image you reviewed is no longer the current capture. Accept from the latest report instead.");
  }
  if (notPng(capture) !== undefined) return refused(409, `Current capture for ${slug} is not a valid PNG (failed capture payload) — refusing to make it the baseline.`);
  try {
    await mkdir(join(projectDir, "baseline"), { recursive: true });
    // Written, not copied: a copy can keep the capture's time, and the report reads a baseline newer than itself as accepted.
    await writeFile(join(projectDir, "baseline", `${slug}.png`), capture);
  } catch (err) {
    return refused(500, `Failed to update baseline: ${(err as Error).message}`);
  }
  return { status: 200, body: { status: "success", slug, message: "Baseline updated" } };
}

/** A Basic authorization that carries `password`, whatever its user name. */
function carries(password: string, authorization: string | undefined): boolean {
  const m = /^Basic\s+([A-Za-z0-9+/]+={0,2})\s*$/i.exec(authorization ?? "");
  if (m === null) return false;
  const pair = Buffer.from(m[1] as string, "base64").toString("utf8");
  const colon = pair.indexOf(":");
  return colon >= 0 && secretMatches(password, pair.slice(colon + 1));
}

export interface VisualServer {
  /** `http://127.0.0.1:<port>/` */
  url: string;
  close(): Promise<void>;
}

/**
 * .omniqa/visual/ on a port: its files as they are, a report page with this server's token written in, and a run's `accept`
 * (GET ?slug&token) that the token must come with. On loopback alone by default: a page of any website open in the same
 * browser can send a GET here, but cannot read the report's token, and a name that only resolves to this machine is refused,
 * so none can read it either. With a `password` (omniqa serve's OMNIQA_REPORT_PASSWORD) every request must bring it, as a
 * Basic authorization under any user name, and the server answers under any name: a tunnel or a proxy in front of it sends
 * its own.
 */
export async function visualServer(cwd: string, o: { port?: number; token?: string; host?: string; password?: string } = {}): Promise<VisualServer> {
  const root = join(cwd, VISUAL_DIR);
  const token = o.token ?? randomBytes(16).toString("hex");
  const server = createServer(async (req, res) => {
    const reply = (r: ServerResponse, status: number, body: string | Buffer, headers: Record<string, string> = { "content-type": "application/json" }) => {
      r.writeHead(status, { ...headers, "cache-control": "no-store", connection: "close" });
      r.end(req.method === "HEAD" ? undefined : body);
    };
    const { port } = server.address() as { port: number };
    if (o.password !== undefined) {
      if (!carries(o.password, req.headers.authorization)) return reply(res, 401, '{"status":"error","message":"the reports ask for their password"}', { "content-type": "application/json", "www-authenticate": 'Basic realm="omniqa visual reports", charset="UTF-8"' });
    } else if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) return reply(res, 403, '{"status":"error","message":"this server answers at 127.0.0.1 only"}');
    if (req.method !== "GET" && req.method !== "HEAD") return reply(res, 405, '{"status":"error","message":"GET and HEAD only"}');
    const url = new URL(req.url ?? "/", "http://x");
    let parts: string[];
    try {
      parts = url.pathname.split("/").filter((p) => p !== "").map(decodeURIComponent);
    } catch {
      return reply(res, 400, '{"status":"error","message":"a path that is not url-encoded"}');
    }
    if (!parts.every(plainName)) return reply(res, 404, '{"status":"error","message":"not found"}');
    if (parts.length === 5 && parts[2] === "runs" && parts[4] === "accept") {
      if (url.searchParams.get("token") !== token) return reply(res, 403, JSON.stringify({ status: "error", message: "this page's token is not this server's: open the report again with omniqa visual report" }));
      const r = await accept(join(root, parts[0] as string, parts[1] as string), parts[3] as string, url.searchParams.get("slug"));
      return reply(res, r.status, JSON.stringify(r.body));
    }
    const file = join(root, ...parts);
    const info = await stat(file).catch(() => undefined);
    if (info === undefined || !info.isFile()) return reply(res, 404, '{"status":"error","message":"not found"}');
    const headers = { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "last-modified": info.mtime.toUTCString() };
    const body = await readFile(file);
    return reply(res, 200, parts.at(-1) === "report.html" ? body.toString("utf8").replaceAll(TOKEN_PLACEHOLDER, token) : body, headers);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port ?? 0, o.host ?? "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}/`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections();
      }),
  };
}

export async function visual(args: string[], cwd: string): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === undefined || sub === "--help" || sub === "-h" || rest.includes("--help") || rest.includes("-h")) {
    process.stdout.write(USAGE);
    return sub === undefined ? 1 : 0;
  }
  if (sub !== "report") {
    process.stderr.write(`omniqa visual: unknown subcommand ${JSON.stringify(sub)}\n\n${USAGE}`);
    return 1;
  }
  let values: { env?: string; project?: string[]; port?: string };
  try {
    ({ values } = parseArgs({ args: rest, options: { env: { type: "string" }, project: { type: "string", multiple: true }, port: { type: "string" } } }));
    if (values.port !== undefined && !/^\d+$/.test(values.port)) throw new Error("--port needs a port number");
  } catch (err) {
    process.stderr.write(`omniqa visual report: ${(err as Error).message}\n`);
    return 1;
  }
  const reports = latestReports(cwd, { ...(values.env === undefined ? {} : { env: values.env }), ...(values.project === undefined ? {} : { projects: values.project }) });
  if (reports.length === 0) {
    process.stderr.write(`omniqa visual report: no visual run in ${posix(VISUAL_DIR)} yet${values.env === undefined && values.project === undefined ? "" : " for what was named"}: omniqa test visual takes one\n`);
    return 1;
  }
  const server = await visualServer(cwd, values.port === undefined ? {} : { port: Number(values.port) });
  const label = (r: (typeof reports)[number]): string => `${decodeURIComponent(r.project)} on ${decodeURIComponent(r.environment)}`;
  const w = Math.max(...reports.map((r) => label(r).length));
  process.stdout.write(`omniqa visual report: serving ${posix(VISUAL_DIR)} on ${server.url} ${dim("(Ctrl-C stops it)")}\n`);
  for (const r of reports) {
    const page = `${server.url}${[r.environment, r.project, "runs", r.run].map(encodeURIComponent).join("/")}/report.html`;
    process.stdout.write(`  ${label(r).padEnd(w)}  ${key(page)}\n`);
    openInBrowser(page);
  }
  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await server.close();
  return 0;
}
