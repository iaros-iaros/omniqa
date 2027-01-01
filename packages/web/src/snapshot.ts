import type { FrameLike, PageLike } from "./driver.ts";
import type { Snapshot, SnapshotElement } from "@omniqa/core";
import { snapshot } from "./vendor/snapshot.js";
import { wheelable } from "./wheel.ts";

export interface WebSnapshotElement extends SnapshotElement {
  /** The middle of the element's box in the top page's viewport, in CSS pixels, through every iframe that leads to it. */
  at: { x: number; y: number };
  /** Id in `window.__omniqa.nodes` of the element's own frame. */
  node: number;
  /** Ids of the iframe hosts from the top document down, each in its parent frame's cache. */
  frame: number[];
  tag: string;
}

export interface WebSnapshot extends Snapshot {
  elements: WebSnapshotElement[];
}

/** A document as the script reads it: what a wheel can move is told of the whole page (`takeSnapshot`). */
type Read = Omit<WebSnapshot, "canScrollDown" | "canScrollUp">;

/** A visible iframe of another origin, which the page's script cannot read: its host as a row names one, where what the frame shows belongs, and where the frame's own viewport starts in that of the document around it (`at`). */
interface Hole {
  frame: number[];
  host: number;
  row: number;
  text: number;
  at: { x: number; y: number };
}

/** The script's own limits (vendor/snapshot.js), held for the whole page: a frame's rows and words count as the page's. */
const MAX_ELEMENTS = 250;
const MAX_TEXT = 6000;

/**
 * How long a frame of another site has to answer a question of the page's, in ms. Such a frame is somebody else's script
 * (an advertisement, a chat widget) in a process of its own: one that is busy for good holds nothing of the page, and must
 * not hold each step of a test, or each page of a walk, until that one's own limit.
 */
export const FRAME_WAIT = 2_000;

/** What `work` answers within `ms`, or null: when it is late, when it fails. */
export function soon<T>(work: Promise<T>, ms = FRAME_WAIT): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([work.catch(() => null), late]).finally(() => clearTimeout(timer));
}

/**
 * One document as the script reads it, same-origin iframes included, and each frame of another origin in it as that frame's
 * own script reads it, to any depth: its rows put where the iframe stands, their `frame` chains led by the iframe's hosts and
 * their places counted from where the iframe puts its viewport, and its words where the iframe is in the text. A frame that is gone, or does not answer in time (`FRAME_WAIT`: each
 * frame its own, the frames in it theirs), is left as the iframe it was.
 */
async function read(frame: FrameLike, top = true): Promise<Read | null> {
  const asked = frame.evaluate(snapshot) as Promise<(Read & { holes?: Hole[] }) | null>;
  const raw = top ? await asked : await soon(asked);
  if (raw === null) return null;
  const { holes = [], ...page } = raw;
  // From the last to the first: the places of the ones before stay what the script said.
  for (const hole of holes.toReversed()) {
    const inner = await enter(frame, hole)
      .then((child) => (child === null ? null : read(child, false)))
      .catch(() => null);
    if (inner === null) continue;
    const hosts = [...hole.frame, hole.host];
    page.elements.splice(hole.row, 0, ...inner.elements.map((e) => ({ ...e, frame: [...hosts, ...e.frame], at: { x: hole.at.x + e.at.x, y: hole.at.y + e.at.y } })));
    page.text = [page.text.slice(0, hole.text), inner.text, page.text.slice(hole.text)].map((part) => part.trim()).filter((part) => part !== "").join("\n");
  }
  return page;
}

/** The frame a hole's iframe hosts: down the same-origin hosts that lead to it, each in its own frame, as the engine resolves a row's. */
async function enter(frame: FrameLike, hole: Hole): Promise<FrameLike | null> {
  let at: FrameLike | null = frame;
  for (const id of [...hole.frame, hole.host]) {
    const host = (await at.evaluateHandle((node) => window.__omniqa?.nodes.get(node) ?? null, id)).asElement();
    at = host === null ? null : await host.contentFrame();
    // Not waited for: beside a frame whose script is busy for good, Firefox answers no release of a handle of the page (measured on 159).
    void host?.dispose();
    if (at === null) return null;
  }
  return at;
}

/**
 * All a page says, whatever of it the screen shows: its document and the frames of its own origin as the script reads them
 * without the screen's limit, so the rows and the words that are scrolled away too. Its rows are numbered for this read alone:
 * what a model is shown, and what is acted on, is `takeSnapshot`'s. A page on its way elsewhere is not waited for: the asker
 * goes by the screen then.
 * ponytail: the first 60 000 characters and 2000 rows (vendor/snapshot.js), nothing of a frame of another origin (each is a
 * question of its own, and a busy one takes `FRAME_WAIT`), and what no scroll brings to the screen (a closed menu beside it)
 * counts as scrolled away. Each frame asked as `read` asks it, if a result is ever looked for in one that is below the screen.
 */
export async function takeWhole(page: PageLike): Promise<WebSnapshot> {
  const raw = (await page.mainFrame().evaluate(snapshot, true)) as (Read & { holes?: Hole[] }) | null;
  if (raw === null) throw new Error("omniqa: the page has no document body; is it still navigating?");
  const { holes: _, ...all } = raw;
  return { ...all, canScrollDown: false, canScrollUp: false };
}

/** How long a page on its way to another document has to show that one's body, in ms. */
const NEXT_DOCUMENT = 5_000;

/**
 * The numbered element table and visible text the executor sees beside the screenshot. A page goes elsewhere by itself too (the
 * result it was working on is another page's), and a read at that moment is cut off, or finds a document whose body has not
 * come yet. That is no answer: the next document is read, as the driver asks it for an element again. A document that is
 * complete without a body (a picture, a feed) will have none.
 */
export async function takeSnapshot(page: PageLike): Promise<WebSnapshot> {
  const until = Date.now() + NEXT_DOCUMENT;
  const whole = () =>
    read(page.mainFrame()).catch((err: Error) => {
      if (/Execution context was destroyed/.test(err.message)) return null;
      throw err;
    });
  let result = await whole();
  while (result === null) {
    const bare = await page.evaluate(() => document.body === null && document.readyState === "complete").catch(() => false);
    if (bare || Date.now() >= until) throw new Error("omniqa: the page has no document body; is it still navigating?");
    await page.waitForTimeout(100);
    result = await whole();
  }
  // Of more rows than the table holds the disabled ones go first: the taken seats of a seat map pushed out the button after it.
  let over = result.elements.length - MAX_ELEMENTS;
  result.elements = result.elements.filter((e) => e.enabled !== false || over-- <= 0).slice(0, MAX_ELEMENTS).map((e, i) => ({ ...e, ref: `e${i + 1}` }));
  result.text = result.text.slice(0, MAX_TEXT);
  // A page that left meanwhile has nothing to scroll: its next read says what the new one has.
  const wheel = await page.evaluate(wheelable).catch(() => undefined);
  return { ...result, canScrollDown: wheel !== undefined && (wheel.page.down || wheel.pane.down), canScrollUp: wheel !== undefined && (wheel.page.up || wheel.pane.up) };
}
