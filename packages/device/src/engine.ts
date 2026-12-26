import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { converted, describeTarget, elementName, fingerprintHolds, matchesAround, onElement, pngSize, refusePoint, ReplayMiss, type Act, type Action, type Decision, type DevicePlatform, type Engine, type Film, type Fingerprint, type Screenshot, type Seen, type Snapshot, type SnapshotElement, type Target, type Verb } from "@omniqa/core";
import { browserOf, type DeviceClient, type DeviceNode, type DeviceRect, type DeviceSnapshotResult } from "./client.ts";
import { describeRow, findRow, type Row } from "./seen.ts";

export interface DeviceSnapshotElement extends SnapshotElement {
  /** identifier | kind | label (placeholder for a field): finds the same element in a later snapshot, whose refs differ. */
  node: string;
  /** Position in the interactive tree the row came from, to tell twins with the same key apart. */
  index: number;
}

export interface DeviceSnapshot extends Snapshot {
  elements: DeviceSnapshotElement[];
}

export const kindOf = (n: DeviceNode): string => n.kind ?? n.type?.toLowerCase() ?? "other";
/** What the executor sees as the name: the label, else Android's content description, else a field's placeholder. */
export const labelOf = (n: DeviceNode): string => n.label ?? n.contentDescription ?? n.placeholder ?? "";
/** The stable name of a field is its placeholder: iOS and Android label a filled field with its text. */
export const stableLabel = (n: DeviceNode): string => (n.editable ? (n.placeholder ?? n.label ?? "") : labelOf(n));

export function nodeKey(n: DeviceNode): string {
  return `${n.identifier ?? ""}|${kindOf(n)}|${stableLabel(n)}`;
}

/** The screen's name: the navigation bar's visible title (its text child; iOS puts the back button's title in the bar's identifier), else the first heading, else the app. */
function titleOf(nodes: DeviceNode[], fallback: string): string {
  const bar = nodes.find((n) => kindOf(n) === "navigation-bar");
  const barTitle = bar === undefined ? undefined : nodes.find((n) => n.parentIndex === bar.index && kindOf(n) === "text" && n.label)?.label;
  const heading = nodes.find((n) => kindOf(n) === "heading" && n.label);
  return barTitle || heading?.label || fallback;
}

/**
 * The nodes of agent-device's interactive view that are rows of the element table: every node it offers to act on that has a
 * name, a value or a state; a text that only repeats its parent's label is left out.
 */
export function rowNodes(nodes: DeviceNode[]): DeviceNode[] {
  const byIndex = new Map(nodes.map((n) => [n.index, n]));
  return nodes.filter((n) => {
    if (n.ref === undefined || n.systemBar !== undefined) return false;
    const name = labelOf(n);
    if (name === "" && !n.editable && n.checked === undefined) return false;
    const parent = n.parentIndex === undefined ? undefined : byIndex.get(n.parentIndex);
    return !(kindOf(n) === "text" && parent !== undefined && labelOf(parent) === name);
  });
}

/** A row as a recording reads it: its kind, and its stable words (a field's placeholder, since a filled field is labelled with its text). */
const rowOf = (n: DeviceNode): Row => ({ role: kindOf(n), name: stableLabel(n).replace(/\s+/g, " ").trim() });

/**
 * What a recording keeps of `node`, a row of the interactive view `nodes`: what a user sees of it (`describeRow`). Undefined for
 * a node that is no row, and for one its own description does not find on the screen it was made on.
 */
export function describeNode(node: DeviceNode, nodes: DeviceNode[]): Seen | undefined {
  const shown = rowNodes(nodes);
  const i = shown.indexOf(node);
  if (i === -1) return undefined;
  const rows = shown.map(rowOf);
  const seen = describeRow(rows, i);
  const found = findRow(rows, seen);
  return "at" in found && found.at === i ? seen : undefined;
}

/** The node a description means in the interactive view `nodes`, or why there is none, in the lookup's words. */
export function findNode(nodes: DeviceNode[], seen: Seen): { node: DeviceNode } | { why: string } {
  const shown = rowNodes(nodes);
  const found = findRow(shown.map(rowOf), seen);
  return "at" in found ? { node: shown[found.at] as DeviceNode } : found;
}

/**
 * The executor's page from two snapshots: the rows come from agent-device's interactive view (`rowNodes`), the visible text, the
 * screen name and the scroll hints from the full tree. The interactive snapshot is taken last, so the rows carry refs of the
 * latest snapshot.
 */
export function mapSnapshot(full: DeviceSnapshotResult, interactive: DeviceSnapshotResult, platform: DevicePlatform, app: string): DeviceSnapshot {
  const appId = full.appBundleId ?? app;
  const visible = full.nodes.filter((n) => n.systemBar === undefined);
  const title = titleOf(visible, full.appName ?? appId);
  const elements: DeviceSnapshotElement[] = [];
  for (const n of rowNodes(interactive.nodes)) {
    const name = labelOf(n);
    const element: DeviceSnapshotElement = { ref: n.ref as string, role: kindOf(n), name, node: nodeKey(n), index: n.index };
    if (n.editable) element.value = n.value ?? "";
    if (n.checked !== undefined) element.checked = n.checked;
    if (n.enabled === false) element.enabled = false;
    // A rect without area is no rect (`pointProblem`): no point on such a node is confirmed, and its row says no place.
    if (n.rect !== undefined && n.rect.width > 0 && n.rect.height > 0) element.at = middle(n.rect);
    elements.push(element);
  }
  const lines: string[] = [];
  for (const n of visible) {
    const line = (n.editable ? n.value || n.placeholder : n.label ?? n.contentDescription) ?? "";
    if (line !== "" && line !== lines.at(-1)) lines.push(line);
  }
  return {
    url: `${platform}://${appId}/${title}`,
    title,
    text: lines.join("\n"),
    elements,
    canScrollDown: visible.some((n) => n.hiddenContentBelow === true),
    canScrollUp: visible.some((n) => n.hiddenContentAbove === true),
  };
}

export interface DeviceEngineOptions {
  client: DeviceClient;
  platform: DevicePlatform;
  /** Bundle id, package name or path to a build. */
  app: string;
  /** Simulator or emulator name; agent-device takes the booted one otherwise. */
  device?: string;
  /** A browser app (`BROWSER_APPS`) opens this url, the environment's; a `navigate` path resolves against it. */
  url?: string;
  /**
   * Patterns of the `host:port` a `navigate` may open: the product's own hosts and the linked ones its owner switched on
   * (`tests: true` in `.omniqa/approved-hosts.yaml`). With them, a web url elsewhere is refused, and in a browser app whatever is no
   * web url too. Without them nothing is refused.
   */
  hosts?: string[];
  /** How long replay waits for a recorded element before declaring a miss, in ms. Default 5 s. */
  missTimeout?: number;
  /**
   * How long a call to agent-device may go unanswered, in ms, on top of the wait the call names itself; 0 for no limit.
   * Default: `OMNIQA_ANSWER_TIMEOUT` where it is set, as for a browser's commands, else two minutes.
   */
  answerMs?: number;
  /** A frame before each action and for each attempt that is refused: what a failure report shows of the step. */
  film?: Film;
}

/** The long edge of a film's picture: a phone's screenshot is three times that, and a film keeps forty of them. */
const FILM_EDGE = 960;
/** An action's value as a frame carries it: none for an action that has none. */
const valued = (value: string): { value?: string } => (value === "" ? {} : { value });
/** The middle of a node's rect: where a replayed tap lands. */
const middle = (rect: DeviceRect | undefined): { x: number; y: number } | undefined => (rect === undefined ? undefined : { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });

/** The limit on a browser's commands, which the CLI sets, does not reach agent-device: the same two minutes, and the same variable. */
const ANSWER_MS = 120_000;
const answerLimit = (): number => {
  const set = process.env.OMNIQA_ANSWER_TIMEOUT;
  const ms = set === undefined || set.trim() === "" ? Number.NaN : Number(set);
  return Number.isFinite(ms) && ms >= 0 ? ms : ANSWER_MS;
};

/**
 * The client with each call given `ms` to answer, on top of the wait the call asks for itself (`timeoutMs`, `waitMs`): a
 * device that stopped answering, or a daemon in front of it that took the call and never returned, held the engine for good.
 */
function bounded(client: DeviceClient, ms: number): DeviceClient {
  if (!(ms > 0)) return client;
  const within = <T extends object>(space: T, name: string): T =>
    new Proxy(space, {
      get(target, key, receiver) {
        const member: unknown = Reflect.get(target, key, receiver);
        if (typeof member !== "function") return member;
        return (...args: unknown[]): Promise<unknown> => {
          const own = (args[0] ?? {}) as { timeoutMs?: number; waitMs?: number };
          const limit = Math.min(ms + (own.timeoutMs ?? 0) + (own.waitMs ?? 0), 2 ** 31 - 1);
          let timer: NodeJS.Timeout | undefined;
          const late = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`agent-device ${name}.${String(key)} gave no answer within ${limit} ms: the device, or the daemon in front of it, stopped answering`)), limit);
          });
          return Promise.race([Promise.resolve().then(() => (member as (...a: unknown[]) => unknown).apply(target, args)), late]).finally(() => clearTimeout(timer));
        };
      },
    });
  return new Proxy(client, {
    get(target, key, receiver) {
      const space: unknown = Reflect.get(target, key, receiver);
      return typeof space === "object" && space !== null ? within(space, String(key)) : space;
    },
  });
}

export interface DeviceEngine extends Engine {
  /** Launch the app (relaunching a running one) and claim the device; a cold simulator boot is waited for. */
  open(): Promise<void>;
  /** Close the session, releasing the device. */
  close(): Promise<void>;
  /** A PNG of the screen at full size into `path`: the failure attachment of a device test. */
  saveScreenshot(path: string): Promise<void>;
  /** What the executor cannot do on this engine, by verb, with the reason, and the browser's name when the app is one; given to the agent before planning. */
  capabilities(): { platform: DevicePlatform; unsupported: Partial<Record<Verb, string>>; browser?: string };
}

const ELEMENT_VERBS = new Set<Verb>(["click", "fill", "select", "check", "press", "upload"]);
/** Half a screen per scroll, as a fraction of the viewport. */
const SCROLL_AMOUNT = 0.5;
const UNSUPPORTED: Partial<Record<Verb, string>> = { upload: "not supported on device projects" };

export function fingerprintOf(n: DeviceNode): Fingerprint {
  const attrs: Record<string, string> = {};
  if (n.identifier) attrs.id = n.identifier;
  if (n.placeholder) attrs.placeholder = n.placeholder;
  const fingerprint: Fingerprint = { tag: kindOf(n), text: stableLabel(n).replace(/\s+/g, " ").trim().slice(0, 80) };
  if (Object.keys(attrs).length > 0) fingerprint.attrs = attrs;
  return fingerprint;
}

/** `other[1]/navigation-bar[1]/button[2]`: kinds from the root down, each with its 1-based index among siblings of that kind. */
export function treePath(n: DeviceNode, nodes: DeviceNode[]): string {
  const byIndex = new Map(nodes.map((x) => [x.index, x]));
  const segments: string[] = [];
  for (let node: DeviceNode | undefined = n; node !== undefined; node = node.parentIndex === undefined ? undefined : byIndex.get(node.parentIndex)) {
    const kind = kindOf(node);
    const parent = node.parentIndex;
    const siblings = nodes.filter((x) => x.parentIndex === parent && kindOf(x) === kind);
    segments.unshift(`${kind}[${siblings.indexOf(node) + 1}]`);
  }
  return segments.join("/");
}

/** The nodes a candidate of an earlier version's recording names right now (its accessibility identifier as `testid`, its tree path as `css`); words a recording kept with a gap (an account's value stood there) are matched around it. */
export function matches(nodes: DeviceNode[], target: Target): DeviceNode[] {
  const is = (recorded: string, now: string | undefined): boolean => now !== undefined && matchesAround(recorded, now);
  switch (target.kind) {
    case "testid":
      return nodes.filter((n) => n.identifier === target.value);
    case "role":
      return nodes.filter((n) => kindOf(n) === target.role && is(target.name, labelOf(n)));
    case "label":
      return nodes.filter((n) => n.editable === true && (is(target.value, n.label) || is(target.value, n.placeholder)));
    case "placeholder":
      return nodes.filter((n) => is(target.value, n.placeholder));
    case "text":
      return nodes.filter((n) => is(target.value, labelOf(n)));
    case "css":
      return nodes.filter((n) => treePath(n, nodes) === target.value);
  }
}

/** The box a snapshot's rects are measured in: its viewport, else the largest rect on screen outside the system bars (the macOS desktop and the Linux backend report no viewport). */
export function screenBox(s: DeviceSnapshotResult): { width: number; height: number } | undefined {
  if (s.viewport !== undefined) return s.viewport;
  // ponytail: the fallback assumes the largest rect starts at the screenshot's top-left corner and spans it; on the macOS desktop (window-space rects) and the Linux backend a window away from the corner shifts every point; offset the point by the fallback rect's x and y.
  const rects = s.nodes.flatMap((n) => (n.rect === undefined || n.systemBar !== undefined ? [] : [n.rect]));
  return rects.toSorted((a, b) => b.width * b.height - a.width * a.height)[0];
}

const area = (r: DeviceRect): number => r.width * r.height;

/**
 * Why a tap at (x, y), in the units of the snapshot's rects, is not confirmed on `node`, or undefined when it is: the node has no rect, the
 * point is outside it (naming the smallest labelled node there), or agent-device reports it covered (naming the cover when it can).
 */
export function pointProblem(node: DeviceNode, x: number, y: number, nodes: DeviceNode[]): string | undefined {
  const inside = (r: DeviceRect) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;
  // A rect without area is no rect: agent-device itself ignores such rects, and Android clamps an invisible view's bounds to 0 × 0.
  if (node.rect === undefined || node.rect.width <= 0 || node.rect.height <= 0) return "the app reports no bounds for it, so no point on it can be confirmed";
  if (!inside(node.rect)) {
    const there = nodes.filter((n) => n.rect !== undefined && inside(n.rect) && labelOf(n) !== "").toSorted((a, b) => area(a.rect as DeviceRect) - area(b.rect as DeviceRect))[0];
    return there === undefined ? "the app lists nothing there" : `the element there is ${kindOf(there)} ${JSON.stringify(labelOf(there))}`;
  }
  if (node.interactionBlocked === "covered") return node.coveredBy === undefined ? "something covers it" : `it is covered by ${node.coveredBy.kind}${node.coveredBy.label === undefined ? "" : ` ${JSON.stringify(node.coveredBy.label)}`}`;
  return undefined;
}

/**
 * The node an action names in the interactive view `nodes`, or why there is none. An action kept by what a user sees is looked
 * up by that (`findNode`); one of an earlier version's recording by its candidates: the first that matches exactly one node
 * whose fingerprint still holds.
 */
export function nodeOf(nodes: DeviceNode[], action: Action): { node: DeviceNode } | { why: string } {
  if (action.seen !== undefined) {
    const found = findNode(nodes, action.seen);
    return "node" in found && found.node.ref === undefined ? { why: `${action.seen.role} ${JSON.stringify(action.seen.name)} has no ref` } : found;
  }
  const { targets = [], fingerprint } = action;
  if (targets.length === 0) return { why: "no candidate matched: no candidates recorded" };
  const tried: string[] = [];
  for (const target of targets) {
    const found = matches(nodes, target);
    if (found.length !== 1) {
      tried.push(`${describeTarget(target)} matched ${found.length}`);
      continue;
    }
    const node = found[0] as DeviceNode;
    if (fingerprint !== undefined) {
      const current = fingerprintOf(node);
      // A role candidate matched kind and label, so only the kind and the recorded attrs must still hold (the web engine's rule).
      const expected = target.kind === "role" ? { ...fingerprint, text: current.text } : fingerprint;
      if (!fingerprintHolds(expected, current)) {
        tried.push(`${describeTarget(target)} matched a ${current.tag} ${JSON.stringify(current.text)}`);
        continue;
      }
    }
    if (node.ref === undefined) {
      tried.push(`${describeTarget(target)} has no ref`);
      continue;
    }
    return { node };
  }
  return { why: `no candidate matched: ${tried.join("; ")}` };
}

/**
 * That node in a fresh interactive snapshot, with the snapshot's nodes. Screens render late, so a miss is declared only after
 * `timeout` ms.
 */
async function resolveDeviceNode(client: DeviceClient, action: Action, timeout: number): Promise<{ node: DeviceNode; nodes: DeviceNode[] }> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const { nodes } = await client.capture.snapshot({ interactiveOnly: true });
    const found = nodeOf(nodes, action);
    if ("node" in found) return { node: found.node, nodes };
    if (Date.now() >= deadline) throw new ReplayMiss(found.why);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** The ref, in a fresh interactive snapshot, of the element an action names. */
export async function resolveDeviceTarget(client: DeviceClient, action: Action, timeout = 5_000): Promise<string> {
  return (await resolveDeviceNode(client, action, timeout)).node.ref as string;
}

/** The agent-device engine: snapshots mapped to numbered rows, every action on a ref of the latest snapshot, an action's element recorded by what a user sees of it. */
export function createDeviceEngine(o: DeviceEngineOptions): DeviceEngine {
  const { platform, app, url } = o;
  const client = bounded(o.client, o.answerMs ?? answerLimit());
  const missTimeout = o.missTimeout ?? 5_000;
  const selection = { platform, ...(o.device === undefined ? {} : { device: o.device }) };
  const browser = browserOf(app);
  /** The screen settled: half a second without a change, ten seconds at most; a wait that fails leaves the next snapshot to tell. */
  const settled = (): Promise<void> => client.command.wait({ stable: true, quietMs: 500, timeoutMs: 10_000 }).then(() => undefined, () => undefined);
  /** The box the latest snapshot's rects are measured in: what a screenshot's scale relates its image to. */
  let box: { width: number; height: number } | undefined;
  /** The long edge of a capture at full size, learnt from the first capture over the cap and again whenever one comes out over it: what sizes the later captures to the cap. */
  let fullEdge: number | undefined;
  /** Image pixels per point of the last screenshot: a refusal gives the model its own point back in them. */
  let shot = 1;
  /** The interactive view each snapshot's rows were made from: where `finds` looks a recorded action up. */
  const viewOf = new WeakMap<Snapshot, DeviceNode[]>();

  /** One capture, scaled by `scale` when given. agent-device writes it to a file: read at once and removed, so the screenshot stays in memory. */
  async function capture(scale: number | undefined): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "omniqa-screen-"));
    try {
      const file = join(dir, "screen.png");
      // Not stabilised: on Android that switches the status bar to demo mode and waits a second, on every step's capture.
      await client.capture.screenshot({ path: file, stabilize: false, ...(scale === undefined ? {} : { scale }) });
      return (await readFile(file)).toString("base64");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async function key(value: string): Promise<void> {
    const name = value.trim().toLowerCase();
    if (name === "enter" || name === "return") await client.command.keyboard({ action: "enter" });
    else if (name === "escape") await client.command.keyboard({ action: "dismiss" });
    else if (name === "back") await client.command.back({ settle: true });
    else throw new Error(`key ${JSON.stringify(value)} is not supported on device projects: Enter, Escape (dismiss the keyboard) and Back are`);
  }

  async function act(node: string, verb: Verb, value: string): Promise<void> {
    // Snapshot nodes carry `e4`; the interaction commands read a bare word as a selector and want the `@e4` ref form.
    const ref = `@${node}`;
    switch (verb) {
      case "click":
      case "select":
      case "check":
        await client.interactions.press({ ref, settle: true });
        return;
      case "fill":
        try {
          // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- agent-device's fill, not Array.prototype.fill
          await client.interactions.fill({ ref, text: value, settle: true });
        } catch (err) {
          // A web page's field in Safari: agent-device's fill taps it (the keyboard comes up), then finds no native text input to clear and gives up
          // (observed); typing into the focused field fills it. The tap expired the snapshot's refs, so no second press.
          // ponytail: a web field that already holds text keeps it in front of the new text; clearing needs a select-all agent-device does not offer.
          if (browser === undefined || !/no text input found/.test((err as Error).message)) throw err;
          await client.interactions.type({ text: value });
        }
        return;
      case "press":
        return key(value);
      case "upload":
        throw new Error(`upload is ${UNSUPPORTED.upload}`);
      default:
        throw new Error(`${verb} does not act on an element`);
    }
  }

  const own = o.hosts?.map((pattern) => new RegExp(pattern));
  /**
   * Refuses a url that is no page of the product: another site (where the url itself could carry what the model has read)
   * and, in a browser, a file or a script. A native app's deep link is opened.
   * ponytail: whatever its scheme (tel:, another app's), since no file says which schemes are the app's; an `apps` entry
   * that names them would limit it.
   */
  const onProduct = (target: string): void => {
    if (own === undefined) return;
    const parsed = URL.parse(target);
    const web = parsed !== null && /^https?:$/.test(parsed.protocol);
    if (web ? own.some((host) => host.test(`${parsed.hostname}:${parsed.port || (parsed.protocol === "https:" ? "443" : "80")}`)) : browser === undefined) return;
    throw new Error(`navigate stays on the product's hosts and those .omniqa/approved-hosts.yaml says tests: true for: ${JSON.stringify(target)} is ${web ? `on ${parsed.hostname}` : "no page of a site"}`);
  };

  /** A screenshot at most `maxEdge` on its long edge, and its image pixels per point of the snapshot's rects. */
  async function shotOf(maxEdge: number): Promise<Screenshot> {
    // agent-device's scale takes a factor; floored to three decimals, the long edge never passes the cap. The PNG's own header gives the size.
    const factor = () => (fullEdge === undefined || fullEdge <= maxEdge ? undefined : Math.floor((maxEdge / fullEdge) * 1000) / 1000);
    const scaled = factor();
    let png = await capture(scaled);
    let size = pngSize(png);
    if (Math.max(size.width, size.height) > maxEdge) {
      // The first capture over the cap, or a window that grew since the last one (a desktop app's): the full size again, from this capture
      // when it is a full-size one, else from one more, then a capture at the new factor.
      if (scaled !== undefined) size = pngSize(await capture(undefined));
      fullEdge = Math.max(size.width, size.height);
      png = await capture(factor());
    }
    box ??= screenBox(await client.capture.snapshot());
    return { png, scale: box === undefined ? 1 : pngSize(png).width / box.width };
  }

  /**
   * The film's frame of what is about to run: the screen now, at most FILM_EDGE on its long edge, and where the tap lands
   * (`at`, in the units of the snapshot's rects). The picture is the film's own: the scale of the screenshot the model
   * answers from is left alone. A screen that cannot be read is no reason to stop: the action is filmed without a picture.
   */
  async function shoot(what: Omit<Act, "picture" | "point">, at?: { x: number; y: number }): Promise<void> {
    if (o.film === undefined) return;
    const picture = await shotOf(FILM_EDGE).then((s) => ({ data: s.png, type: "image/png" as const, scale: s.scale }), () => undefined);
    await o.film.frame({ ...what, ...(picture === undefined ? {} : { picture, ...(at === undefined ? {} : { point: { x: at.x * picture.scale, y: at.y * picture.scale } }) }) });
  }

  async function pageAction(verb: Verb, value: string): Promise<Action> {
    await shoot({ verb, ...valued(value) });
    switch (verb) {
      case "navigate":
        // The app again, relaunched, when the value is empty or names it (a browser: its url again); else a deep link, or a path of the site a browser shows.
        if (value === "" || value === app) await client.apps.open({ app, ...selection, ...(url === undefined ? {} : { url }), relaunch: true });
        else {
          const target = url === undefined ? value : new URL(value, url).href;
          onProduct(target);
          await client.apps.open({ app, url: target, ...selection });
        }
        if (browser !== undefined) await settled();
        return { verb, value };
      case "scroll": {
        // ponytail: the web's "top" and "bottom" are one swipe that way here; swipe until hiddenContentAbove or hiddenContentBelow clears when a long native list needs its end in one action.
        const direction = value === "up" || value === "top" ? "up" : "down";
        await client.interactions.scroll({ direction, amount: SCROLL_AMOUNT, settle: true });
        return { verb, value: direction };
      }
      case "wait":
        await client.command.wait({ stable: true, quietMs: 500, timeoutMs: 5_000 }).catch(() => undefined);
        return { verb };
      case "press":
        await key(value);
        return { verb, value };
      default:
        throw new Error(`${verb} needs a ref from the element table`);
    }
  }

  return {
    // ponytail: two round trips per snapshot (the full tree for the text, the interactive view for the rows); read both from the full tree if the second trip ever shows in step times.
    async snapshot() {
      const full = await client.capture.snapshot();
      box = screenBox(full);
      const interactive = await client.capture.snapshot({ interactiveOnly: true });
      const snapshot = mapSnapshot(full, interactive, platform, app);
      viewOf.set(snapshot, interactive.nodes);
      return snapshot;
    },

    async screenshot(maxEdge: number): Promise<Screenshot> {
      const screenshot = await shotOf(maxEdge);
      shot = screenshot.scale;
      return screenshot;
    },

    async perform(decision: Decision, snapshot: Snapshot): Promise<Action> {
      const verb = decision.verb as Verb;
      if (decision.ref === "" || !ELEMENT_VERBS.has(verb)) return pageAction(verb, decision.value);
      const element = (snapshot as DeviceSnapshot).elements.find((e) => e.ref === decision.ref);
      if (element === undefined) throw new Error(`no element ${decision.ref} in the snapshot`);
      // agent-device refs are valid only in its latest snapshot, and the model took its time: find the element again by its key.
      const { nodes } = await client.capture.snapshot({ interactiveOnly: true });
      const same = nodes.filter((n) => nodeKey(n) === element.node);
      const node = same.find((n) => n.index === element.index) ?? same[0];
      if (node?.ref === undefined) throw new Error(`${JSON.stringify(element.name)} (${element.role}) is no longer on the screen`);
      // Confirm in the same fresh snapshot that a tap at the model's point lands on this node before anything runs.
      // A press sends its key to the app without touching the node (see act), so there is no tap to confirm.
      const problem = verb === "press" ? undefined : pointProblem(node, decision.x, decision.y, nodes);
      if (problem !== undefined) {
        await shoot({ verb, ...valued(decision.value), name: element.name, refused: problem }, { x: decision.x, y: decision.y });
        throw refusePoint({ x: decision.x * shot, y: decision.y * shot }, element, problem);
      }
      // What is kept of the element is read before anything is done to it.
      const seen = describeNode(node, nodes);
      if (seen === undefined) throw new Error(`${JSON.stringify(element.name)} (${element.role}) is no longer a row of the screen`);
      // The point that was confirmed; a press has none of its own and is drawn in the middle of its node.
      await shoot({ verb, ...valued(decision.value), name: element.name }, verb === "press" ? middle(node.rect) : { x: decision.x, y: decision.y });
      await act(node.ref, verb, decision.value);
      const action: Action = { verb, seen };
      if (decision.value !== "") action.value = decision.value;
      return action;
    },

    // ponytail: no `ready`, so an element that comes after a recorded wait has the miss timeout like any other. The loop of the web engine's over resolveDeviceNode and the node's `enabled` once an app's slow screen needs it.
    async replay(action: Action): Promise<Action | void> {
      if (!onElement(action)) {
        await pageAction(action.verb, action.value ?? "");
        return;
      }
      const { node, nodes } = await resolveDeviceNode(client, action, missTimeout);
      // An action of an earlier version's recording, found once more by its candidates, is answered as it is kept from now on;
      // one whose candidate names a node that is no row of the table stays as it is.
      const seen = action.seen === undefined ? describeNode(node, nodes) : undefined;
      const kept = seen === undefined ? undefined : converted(action, seen, []);
      const name = elementName(kept ?? action);
      await shoot({ verb: action.verb, ...valued(action.value ?? ""), ...(name === undefined ? {} : { name }) }, middle(node.rect));
      await act(node.ref as string, action.verb, action.value ?? "");
      return kept;
    },

    // The rows of a snapshot this engine took: asked of the view it was made from, with no round trip to the device.
    async finds(actions: Action[], snapshot: Snapshot): Promise<(string | undefined)[]> {
      const nodes = viewOf.get(snapshot);
      // A candidate of an earlier version's recording may name a node that is no row of the table: no row is answered for it.
      const rows = new Set(snapshot.elements.map((e) => e.ref));
      return actions.map((action) => {
        const found = nodes === undefined || !onElement(action) ? undefined : nodeOf(nodes, action);
        return found !== undefined && "node" in found && rows.has(found.node.ref as string) ? found.node.ref : undefined;
      });
    },

    async open() {
      // ponytail: tests on one device serialise through agent-device's claim (waitMs); run device projects with --workers 1 if the wait ever shows in run times.
      await client.apps.open({ app, ...selection, ...(url === undefined ? {} : { url }), relaunch: true, timeoutMs: 180_000, waitMs: 60_000 });
      // A browser's tree is empty until the page renders (Safari on the simulator, observed): wait for the screen before the first snapshot.
      if (browser !== undefined) await settled();
    },
    async close() {
      // Closing the session ends the device claim and the app's session; agent-device's `close` command is one and the same.
      await client.sessions.close();
    },
    async saveScreenshot(path) {
      await client.capture.screenshot({ path });
    },
    capabilities: () => ({ platform, unsupported: { ...UNSUPPORTED }, ...(browser === undefined ? {} : { browser }) }),
  };
}
