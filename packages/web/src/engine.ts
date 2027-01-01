import { resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ElementHandleLike, FrameLike, LocatorLike, PageLike, RequestLike } from "./driver.ts";
import { converted, elementName, onElement, refusePoint, ReplayMiss, type Act, type Action, type Decision, type Engine, type Film, type Kinds, type Screenshot, type Seen, type SeenFrame, type Snapshot, type Verb } from "@omniqa/core";
import { hostPatterns, linkedPatterns } from "./hosts.ts";
import { describeElement, describeFrame, frameRoot, hitTest, hostLocator, idsAround, isDisabled, kindsOf, locatorFor, readNow, resolveSeen, resolveTarget, type Elsewhere } from "./locators.ts";
import { shrinkPng } from "./png.ts";
import { soon, takeSnapshot, takeWhole, type WebSnapshot } from "./snapshot.ts";
import { wheelable } from "./wheel.ts";

export interface WebEngineOptions {
  /** The attribute a test id of an earlier version's recording is in: an action's locator candidates, and the kind of block a result was told by (`kindsOf`). Nothing recorded now holds one. */
  testIdAttribute: string;
  /** Upload paths in recordings are relative to this directory, and an upload takes a file under it and no other. */
  rootDir: string;
  /** The environment's url. With it, `navigate` opens a page of the product's own hosts and nothing else. */
  baseURL?: string;
  /** The hosts the product links to that `.omniqa/approved-hosts.yaml` says `tests: true` for: `navigate` opens their pages too (a mail catcher, a sign-in on another host). */
  linkedHosts?: string[];
  /** Per-action timeout in ms. Default 10 s. */
  actionTimeout?: number;
  /** How long replay waits for a recorded element before declaring a miss, in ms. Default 5 s. */
  missTimeout?: number;
  /** A frame before each action and for each attempt that is refused: what a failure report shows of the step. */
  film?: Film;
}

/** An action's value as a frame carries it: none for an action that has none. */
const valued = (value: string): { value?: string } => (value === "" ? {} : { value });

/** A JPEG's width, from its frame header (the SOF segment): what a capture's pixels per CSS pixel are read off. */
export function jpegWidth(jpeg: Buffer): number {
  for (let at = 2; at + 9 < jpeg.length; at += 2 + jpeg.readUInt16BE(at + 2)) {
    const marker = jpeg[at + 1] as number;
    if (jpeg[at] !== 0xff) break;
    // SOF0 to SOF15, without the three of that range that are no frame header (DHT, JPG, DAC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return jpeg.readUInt16BE(at + 7);
  }
  throw new Error("the capture is not a JPEG");
}


const ELEMENT_VERBS = new Set<Verb>(["click", "fill", "select", "check", "press", "upload"]);

/**
 * An element as the driver's log quotes it, with an attribute cut after 60 characters and an address before its query: a frame's
 * address is hundreds of characters of one visit's parameters, a session's token among them, and the line that quotes it is kept
 * with the failure in a project's files (its state, a test's note).
 */
const brief = (log: string): string => log.replace(/(="[^"?…\n]*\?)[^"…\n]+…?/g, "$1…").replace(/(="[^"…\n]{60})[^"…\n]*…?/g, "$1…");

/** The driver buries why an action kept waiting (an overlay, a hidden or disabled element) in its call log, as Playwright did; the executor only reads the first line. */
export function explained(err: Error): Error {
  const [first, ...log] = brief(err.message).split("\n");
  const why = log.map((l) => l.trim().replace(/^- /, "")).filter((l) => /intercepts pointer events|not visible|not enabled|not editable|not attached|not stable|outside of the viewport/.test(l)).pop();
  err.message = [why === undefined ? first : `${first} ${why}`, ...log].join("\n");
  return err;
}

/**
 * Whether an action's time ran out with no element to do it on, so that nothing was done: the last thing the driver's call log says, but
 * for how far one more try had come by then, is that the element was looked for, or that the one found had left the page. A first
 * try that is still under way has its element.
 */
export function unplaced(err: Error): boolean {
  const underWay = /^retrying \w+ action$|^waiting for element to be |^element is (?!not )|^scrolling into view|^done scrolling$/;
  const [, , ...log] = err.message.trimEnd().split("\n").map((l) => l.trim().replace(/^- /, ""));
  const last = log.filter((l) => !underWay.test(l)).pop();
  return last !== undefined && (last === log[0] || last === "element is not attached to the DOM");
}
const SCROLL_PX = 560;
/** The wheel per scroll value. bottom and top are one wheel far past any page, which the browser stops at the end of what scrolls under the pointer: a footer ten screens down is one action, not a model call per screen (seen on the dogfood: 16 scrolls to a footer, 8 actions a step in the writer's session). */
const WHEEL: Record<string, number> = { down: SCROLL_PX, up: -SCROLL_PX, bottom: 1_000_000, top: -1_000_000 };

/** The web engine: snapshots through the vendored script, records what a user sees of the element it acts on, and replays a recording by finding that again. */
export function createWebEngine(page: PageLike, opts: WebEngineOptions): Engine {
  const timeout = opts.actionTimeout ?? 10_000;
  const missTimeout = opts.missTimeout ?? 5_000;
  // ponytail: a fixed 100 ms settle after every action; replace with a DOM-quiet wait if pages with slow handlers flake.
  const settle = () => page.waitForTimeout(100);
  /** Image pixels per CSS pixel of the last screenshot: a refusal gives the model its own point back in them. */
  let shot = 1;
  /** How often the page's elements were counted (`kinds`): each look has its number, on whichever page the tab is at. */
  let looks = 0;

  /**
   * What the page has asked for since the last action and has no answer to yet, each with the document that asked: Chrome never says
   * how a request ended whose document was replaced. A script's requests and the documents on their way, told by what they are for:
   * to Firefox an event stream, a socket and a beacon are documents too, and the first two stay open by design.
   * ponytail: a long poll and a stream a script reads through fetch are requests like any other, so an action that changes nothing on a
   * page that keeps one open takes three minutes to say so; a worker's requests are not seen. By how long an address has kept its
   * requests open before, if that bites.
   */
  const asked = new Map<RequestLike, string>();
  page.on("request", (request) => {
    if (request.isNavigationRequest() || ["xhr", "fetch"].includes(request.resourceType())) asked.set(request, page.mainFrame().documentId);
  });
  page.on("requestfinished", (request) => asked.delete(request));
  page.on("requestfailed", (request) => asked.delete(request));

  // The model reads the page, and a page may hold text written for it. Two of its actions take a value that reaches past the
  // page, so code keeps each inside what a test is about: a file of the test directory, a page of the product.
  /** ponytail: by the path as it is written; a link inside the test directory that points out of it is the project's own doing. */
  const uploadFile = (value: string): string => {
    const file = resolve(opts.rootDir, value);
    if (!file.startsWith(resolve(opts.rootDir) + sep)) throw new Error(`upload takes a file of the test directory (${opts.rootDir}), and ${JSON.stringify(value)} is outside it`);
    return file;
  };
  const own = opts.baseURL === undefined ? undefined : [...hostPatterns(opts.baseURL), ...linkedPatterns(opts.linkedHosts ?? [])].map((pattern) => new RegExp(pattern));
  /** Refuses a url that is no page of the product: another site (where the url itself could carry what the model has read), a file, a script. */
  const onProduct = (value: string): void => {
    if (own === undefined) return;
    const url = URL.parse(value, opts.baseURL);
    const web = url !== null && /^https?:$/.test(url.protocol);
    if (web && own.some((host) => host.test(`${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`))) return;
    const linked = opts.linkedHosts ?? [];
    throw new Error(`navigate stays on the product (${new URL(opts.baseURL as string).hostname})${linked.length === 0 ? "" : ` and the hosts .omniqa/approved-hosts.yaml says tests: true for (${linked.join(", ")})`}: ${JSON.stringify(value)} is ${web ? `on ${url.hostname}` : "no page of a site"}`);
  };

  /**
   * Image pixels per CSS pixel of a capture `width` pixels wide. They are the page's zoom: below 1 on a phone-sized page without a viewport meta, which
   * shows a 980-pixel layout zoomed out to the screen. Not the image's width over the visual viewport's: that width leaves out a classic scrollbar,
   * which the capture shows. And Firefox has no capture at one image pixel per CSS pixel: on a viewport of two device pixels per CSS pixel its image is
   * twice as wide, and a point read off it would land at twice its coordinates. The image's own width says which it is, against the window's (a
   * classic scrollbar is in both).
   * A screen that has moved over a page wider than itself (a visual viewport offset) shifts no point: the driver tells a box on the screen, the
   * snapshot script a row's place on it, and the hit test adds where the screen starts (`hitTest`).
   */
  async function pixelsOf(width: number): Promise<number> {
    const { zoom, device, inner } = await page.evaluate(() => ({ zoom: window.visualViewport?.scale ?? 1, device: window.devicePixelRatio, inner: window.innerWidth }));
    return zoom * (Math.abs(width - inner * zoom * device) < Math.abs(width - inner * zoom) ? device : 1);
  }

  /**
   * A question to the page that went elsewhere under it is asked again there, as its snapshot is: a page goes on by itself too (a
   * checkout sends it back, a result is another page's), at any moment of a step, and the driver's word for that ended the test.
   */
  async function again<T>(ask: () => Promise<T>): Promise<T> {
    for (const until = Date.now() + missTimeout; ; await settle()) {
      try {
        return await ask();
      } catch (err) {
        if (!/Execution context was destroyed/.test((err as Error).message) || Date.now() >= until) throw err;
      }
    }
  }

  /** The visual viewport as a PNG whose long edge is at most `maxEdge`, and its image pixels per CSS pixel. */
  async function capture(maxEdge: number): Promise<Screenshot> {
    // The visual viewport at one image pixel per screen pixel; over the cap it is scaled down in OmniQA's own process (node:zlib, shrinkPng), never in the page.
    // The carets are left alone (caret: "initial"; hiding them would set caret-color on every input and leave style="" behind). And like an action the
    // screenshot times out: the driver waits for the page's fonts first, so a page whose fonts never settle would otherwise hang the test.
    const image = await page.screenshot({ scale: "css", caret: "initial", timeout });
    // The PNG's IHDR (bytes 16 to 23) gives its size: a capture that the shrunk one replaces is never encoded to base64.
    const width = image.readUInt32BE(16);
    const height = image.readUInt32BE(20);
    const pixels = await pixelsOf(width);
    const long = Math.max(width, height);
    if (long <= maxEdge) return { png: image.toString("base64"), scale: pixels };
    // The long edge comes out at exactly maxEdge and the short one rounded to a whole pixel, so the scale is the long edge's.
    return { png: shrinkPng(image, Math.round((width * maxEdge) / long), Math.round((height * maxEdge) / long)).toString("base64"), scale: (maxEdge / long) * pixels };
  }

  /**
   * The film's frame of what is about to run: the screen now, and where the action lands (`at`, in CSS pixels of the top
   * viewport). The picture is a JPEG of the window as the browser hands it over: a tenth of a PNG's bytes on a page with
   * photographs, and nothing to scale in OmniQA's own process (on the sample shop a frame adds 30 ms to a replayed click,
   * 66 ms as a PNG scaled down). It is the film's own: the scale of the screenshot the model answers from is left alone. A
   * screen that cannot be read is no reason to stop: the action is filmed without a picture.
   * ponytail: a frame is as large as the window in CSS pixels; a 4K window's frames are four times a laptop's. A scale in the capture's clip if that bites.
   */
  async function shoot(what: Omit<Act, "picture" | "point">, at?: { x: number; y: number } | null): Promise<void> {
    if (opts.film === undefined) return;
    const picture = await page.screenshot({ type: "jpeg", quality: 70, scale: "css", caret: "initial", timeout }).then(async (jpeg) => ({ data: jpeg.toString("base64"), type: "image/jpeg" as const, scale: await pixelsOf(jpegWidth(jpeg)) }), () => undefined);
    await opts.film.frame({ ...what, ...(picture === undefined ? {} : { picture, ...(at === undefined || at === null ? {} : { point: { x: at.x * picture.scale, y: at.y * picture.scale } }) }) });
  }
  /** The middle of an element's box, where a replayed action lands. One that left since it was found, or a place that no longer stands still, is not waited for: the action does that, in its own time. */
  const middle = async (locator: LocatorLike): Promise<{ x: number; y: number } | null> => {
    const box = opts.film === undefined ? null : await locator.boundingBox({ timeout: 2_000 }).catch(() => null);
    return box === null ? null : { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };

  /** `before` is a replay's: what the agent does once the element takes the action, right before it lands on that element. */
  async function act(locator: LocatorLike, verb: Verb, value: string, before?: (element: ElementHandleLike) => Promise<unknown>): Promise<void> {
    asked.clear();
    try {
      switch (verb) {
        case "click":
          return await locator.click({ timeout, before });
        case "fill":
          return await locator.fill(value, { timeout, before });
        case "select":
          await locator.selectOption({ label: value }, { timeout, before });
          return;
        case "check":
          return await locator[value === "off" ? "uncheck" : "check"]({ timeout, before, waitAfter: true });
        case "press":
          return await locator.press(value, { timeout, before });
        case "upload":
          return await locator.setInputFiles(uploadFile(value), { timeout, before });
        default:
          throw new Error(`${verb} does not act on an element`);
      }
    } catch (err) {
      // The input was sent, and what ran out is the driver's wait for the document it leads to: an export that takes its server a
      // minute. The action is made, once, and the page is still working (`pending`); to Chrome a link's click is not even over before.
      const sent = /- (performing \w+ action|waiting for scheduled navigations to finish)\n$/.test((err as Error).message);
      if (sent && [...asked.keys()].some((request) => request.isNavigationRequest())) return;
      throw explained(err as Error);
    }
  }

  async function pageAction(verb: Verb, value: string, before?: () => Promise<unknown>): Promise<Action> {
    await shoot({ verb, ...valued(value) });
    await before?.();
    asked.clear();
    switch (verb) {
      case "navigate":
        onProduct(value);
        await page.goto(value, { timeout });
        return { verb, value };
      case "scroll": {
        const direction = Object.hasOwn(WHEEL, value) ? value : "down";
        const way = direction === "up" || direction === "top" ? "up" : "down";
        // The wheel is turned where the pointer is. Where the page itself cannot move that way (an app's shell holds it still and
        // its panes scroll) and the pane in the middle of the screen can, the pointer is put there first, as a user puts it.
        // ponytail: a pane of a page that scrolls itself moves only with the pointer on it, and so does a pane beside the middle; a ref for the scroll if a product's test needs one.
        const can = await page.evaluate(wheelable).catch(() => undefined);
        if (can !== undefined && !can.page[way] && can.pane[way]) await page.mouse.move(can.at.x, can.at.y);
        await page.mouse.wheel(0, WHEEL[direction] as number);
        return { verb, value: direction };
      }
      case "wait":
        await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
        return { verb };
      case "press":
        await page.keyboard.press(value);
        return { verb, value };
      default:
        throw new Error(`${verb} needs a ref from the element table`);
    }
  }

  /** Walk a row's iframe hosts (the snapshot's ids) down to the element's frame; `kept` is each host as a recording keeps it, where one is asked for (`describe`). */
  async function resolveFrame(hosts: number[], describe = false): Promise<{ frame: FrameLike; kept: SeenFrame[] }> {
    let frame = page.mainFrame();
    const kept: SeenFrame[] = [];
    for (const id of hosts) {
      const host = (await frame.evaluateHandle((node) => window.__omniqa?.nodes.get(node) ?? null, id)).asElement();
      const child = host === null ? null : await host.contentFrame();
      if (host === null || child === null) throw new Error(`iframe ${id} is no longer in the page`);
      if (describe) kept.push(await describeFrame(frame, id));
      frame = child;
    }
    return { frame, kept };
  }

  /**
   * The element of a recorded action on the page as it is: by what a user sees of it. An action of an earlier version's
   * recording is found by its locator candidates, and `kept` is that action as it is kept from now on (`convert`): what a user
   * sees of the element they found (of the control around it, where they found the words inside a card), and of each iframe on
   * the way, taken before anything is done to it. One whose own description would not find it again stays as it was recorded.
   * `convert` has the words of the action's step.
   */
  async function located(action: Action, ms: number, convert?: { step: string | undefined }): Promise<{ locator: LocatorLike; kept?: Action }> {
    const frame = action.frame ?? [];
    if (action.seen !== undefined) return { locator: await resolveSeen(frameRoot(page, frame), action.seen, ms) };
    const locator = await resolveTarget(frameRoot(page, frame), action.targets ?? [], action.fingerprint, opts.testIdAttribute, ms);
    if (convert === undefined) return { locator };
    const seen = (await locator.seen({ ...convert, around: true, timeout: 2_000 }).catch(() => null)) as Seen | null;
    const hosts = await Promise.all(frame.map((host, i) => hostLocator(frameRoot(page, frame.slice(0, i)), host).seenFrame({ timeout: 2_000 }).catch(() => null)));
    return seen === null || hosts.includes(null) ? { locator } : { locator, kept: converted(action, seen, hosts as SeenFrame[]) };
  }

  /**
   * `hitTest` from the top document down: where the element's hosts lead through a frame of another origin, which the script of
   * the document around it cannot enter, it is asked again in that frame, at the point of that frame's viewport. A frame
   * that went meanwhile is nothing there ("").
   */
  async function hitTestThrough(element: { frame: number[]; node: number }, x: number, y: number): Promise<Elsewhere | null> {
    let there = await page.evaluate(hitTest, { x, y, frame: element.frame, node: element.node });
    for (let from = 0; there !== null && "enter" in there; ) {
      from += there.enter;
      const point = { x: there.x, y: there.y };
      there = await resolveFrame(element.frame.slice(0, from)).then(({ frame }) => frame.evaluate(hitTest, { ...point, frame: element.frame.slice(from), node: element.node }), () => ({ there: "", hosts: [], around: [] }));
      // Asked in that frame, the hosts it answers start there: the ones that led into it go before them.
      if (there !== null && "hosts" in there) there = { ...there, hosts: [...element.frame.slice(0, from), ...there.hosts] };
    }
    return there;
  }

  /** Where (x, y), in CSS pixels of the top viewport, lies for the element: "on" its own box, "off" it (or it has no box), or "gone" when its frame or the element left the page since the snapshot. */
  async function onBox(element: { frame: number[]; node: number }, x: number, y: number): Promise<"on" | "off" | "gone"> {
    try {
      const { frame } = await resolveFrame(element.frame);
      // A page that renders the element again leaves the snapshot's one in the map, disconnected.
      const handle = (await frame.evaluateHandle((node) => {
        const el = window.__omniqa?.nodes.get(node);
        return el?.isConnected === true ? el : null;
      }, element.node)).asElement();
      if (handle === null) return "gone";
      try {
        const box = await handle.boundingBox();
        return box !== null && x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height ? "on" : "off";
      } finally {
        await handle.dispose();
      }
    } catch {
      return "gone";
    }
  }

  /**
   * The ref of the row a recorded action's element is on the page as it is: the element a replay would find by what a user sees
   * of it, and the row is that element or the nearest one around it that is a row (a control that has no row, hidden or out of
   * sight, has none in the card around it either: `idsAround`). The element is not waited for. Ids are a window's own, so only a
   * row whose iframes are the ones the recording leads through counts. Of an earlier version's recording the first locator
   * candidate that finds one element decides, not held to its fingerprint: which row it is today, whatever it reads.
   * ponytail: such a candidate whose one element is hidden ends the search without a row, where a replay goes on to the next: the
   * executor is then told nothing of that action, as before.
   */
  async function rowOf(action: Action, snapshot: WebSnapshot): Promise<string | undefined> {
    const root = frameRoot(page, action.frame ?? []);
    for (const locator of action.seen !== undefined ? [root.getBySeen(action.seen)] : (action.targets ?? []).map((target) => locatorFor(root, target, opts.testIdAttribute))) {
      if ((await locator.count()) === 1) return rowAround((await readNow(locator, idsAround)) ?? [], action, snapshot);
    }
    return undefined;
  }

  /** The ref of the first row of `snapshot` among an element and the ones around it (`ids`, by `idsAround`), inside the iframes that `action` leads through. */
  async function rowAround(ids: number[], { frame = [] }: Action, { elements }: WebSnapshot): Promise<string | undefined> {
    const hosts = await Promise.all(frame.map((host, i) => readNow(hostLocator(frameRoot(page, frame.slice(0, i)), host), (el: Element) => window.__omniqa?.ids.get(el))));
    const rows = elements.filter((e) => isDeepStrictEqual(e.frame, hosts));
    return ids.map((id) => rows.find((e) => e.node === id)?.ref).find((ref) => ref !== undefined);
  }

  /** In the page: the words of the submit button and the address of the form `node` is in (the focused element when it is null); none outside a form. Closure-free for evaluate. */
  const sentBy = (node: number | null): string[] => {
    const el = node === null ? document.activeElement : (window.__omniqa?.nodes.get(node) ?? null);
    const form = el?.closest("form") ?? null;
    if (form === null) return [];
    // The button Enter presses: the form's first one that submits. A field named `action` stands in for the form's own property, so the attribute is read.
    const button = [...form.querySelectorAll<HTMLElement>("button, input[type=submit], input[type=image]")].find((b) => !(b as HTMLButtonElement).disabled && (b.getAttribute("type") ?? "submit").toLowerCase() !== "button" && (b.getAttribute("type") ?? "submit").toLowerCase() !== "reset");
    const words = button === undefined ? "" : (button.innerText || (button as HTMLInputElement).value || button.getAttribute("aria-label") || button.getAttribute("title") || "").replace(/\s+/g, " ").trim();
    return [words, new URL(form.getAttribute("action") ?? "", document.baseURI).href].filter((text) => text !== "");
  };

  return {
    snapshot: () => takeSnapshot(page),

    whole: () => takeWhole(page),

    async submits(ref: string, snapshot: Snapshot): Promise<string[]> {
      const element = (snapshot as WebSnapshot).elements.find((e) => e.ref === ref);
      try {
        if (element !== undefined) return await (await resolveFrame(element.frame)).frame.evaluate(sentBy, element.node);
        // No element named: the key goes to what has the focus, through the iframes that hold it.
        let frame = page.mainFrame();
        for (;;) {
          const active = await frame.evaluateHandle(() => document.activeElement);
          const inner = (await active.asElement()?.contentFrame()) ?? null;
          await active.dispose();
          if (inner === null) break;
          frame = inner;
        }
        return await frame.evaluate(sentBy, null);
      } catch {
        // The page moved on under the question: there is no form to send any more.
        return [];
      }
    },

    async screenshot(maxEdge: number): Promise<Screenshot> {
      const screenshot = await again(() => capture(maxEdge));
      shot = screenshot.scale;
      return screenshot;
    },

    async perform(decision: Decision, snapshot: Snapshot, step?: string): Promise<Action> {
      const verb = decision.verb as Verb;
      if (decision.ref === "" || !ELEMENT_VERBS.has(verb)) {
        const action = await pageAction(verb, decision.value);
        await settle();
        return action;
      }
      const element = (snapshot as WebSnapshot).elements.find((e) => e.ref === decision.ref);
      if (element === undefined) throw new Error(`no element ${decision.ref} in the snapshot`);
      // Confirm on the live page that a click at the model's point lands on this element before anything runs.
      const hit = await hitTestThrough(element, decision.x, decision.y);
      if (hit !== null) {
        const { there } = hit;
        const point = { x: decision.x * shot, y: decision.y * shot };
        const place = await onBox(element, decision.x, decision.y);
        // Removed or rendered again since the snapshot: whatever is at the point now, a twin included, is not the element.
        // Hit on the element's own box, anything but html or body lies over it: "covered", which the agent answers with the overlay hint. Off the box, what is there is only named.
        const covered = there !== "" && there !== "html" && there !== "body" && place === "on";
        // Off the box and on another row's element (or inside it): that row is named. Of rows that read the same, as buttons
        // without words all do, nothing else tells the model which one it sees: told `the topmost element there is svg`, an
        // executor took the icon for a cover of its own button and moved its point around it until the step's budget ran out.
        const rows = (snapshot as WebSnapshot).elements.filter((e) => isDeepStrictEqual(e.frame, hit.hosts));
        const row = hit.around.map((id) => rows.find((e) => e.node === id)).find((e) => e !== undefined);
        const why = place === "gone" ? "it is no longer on the page" : there === "" ? "nothing of the page is there" : covered ? `it is covered by ${there}` : row !== undefined ? `it is on ${row.ref} ${JSON.stringify(row.name)}` : `the topmost element there is ${there}`;
        await shoot({ verb, ...valued(decision.value), name: element.name, refused: why }, { x: decision.x, y: decision.y });
        throw refusePoint(point, element, why);
      }
      const { frame, kept } = await resolveFrame(element.frame, true);
      // What is kept of the element is read before anything is done to it, and the action is done on the element itself.
      const { seen, locator } = await describeElement(frame, element.node, { ...(decision.by === "name" ? {} : { by: decision.by }), step });
      // The point the hit test confirmed; an action without one (a ref alone) lands in the middle of its element.
      await shoot({ verb, ...valued(decision.value), name: element.name }, decision.x < 0 ? await middle(locator) : { x: decision.x, y: decision.y });
      await act(locator, verb, decision.value);
      await settle();
      const action: Action = { verb, seen };
      if (kept.length > 0) action.frame = kept;
      if (decision.value !== "") action.value = decision.value;
      return action;
    },

    async replay(action: Action, before?: Parameters<Engine["replay"]>[1], step?: string): Promise<Action | void> {
      if (!onElement(action)) {
        await pageAction(action.verb, action.value ?? "", before);
        return settle();
      }
      const { locator, kept } = await located(action, missTimeout, { step });
      const name = elementName(kept ?? action);
      await shoot({ verb: action.verb, ...valued(action.value ?? ""), ...(name === undefined ? {} : { name }) }, await middle(locator));
      // Which row it is is asked of the element the driver is about to act on. A second lookup could find what came to its place since.
      await act(locator, action.verb, action.value ?? "", before === undefined ? undefined : (element) => before(async (snapshot) => rowAround(await element.evaluate(idsAround), action, snapshot as WebSnapshot))).catch(async (err: Error) => {
        // Whatever stands at its place is meant, and on a page that draws its list anew all the time each one had left before the action
        // was done on it. A place with nothing to act on is a miss, as it is to the lookup, and the step is planned again.
        if (action.seen?.by !== "place" || !unplaced(err)) throw err;
        throw new ReplayMiss((await locator.missing()) ?? `its list is still changing: what stood at its place had left the page by the time of the ${action.verb}`);
      });
      await settle();
      return kept;
    },

    async ready(action: Action, ms: number): Promise<boolean> {
      const until = Date.now() + ms;
      for (;;) {
        const { locator } = await located(action, until - Date.now());
        const enabled = (await readNow(locator, isDisabled)) === false;
        if (enabled || Date.now() >= until) return enabled;
        await settle();
      }
    },

    async finds(actions: Action[], snapshot: Snapshot): Promise<(string | undefined)[]> {
      // The page moved on under the question, an iframe left it, a frame of another site is busy for good: there is nothing to say of that action.
      return Promise.all(actions.map(async (action) => (await soon(rowOf(action, snapshot as WebSnapshot))) ?? undefined));
    },

    async pending(): Promise<boolean> {
      const now = page.mainFrame().documentId;
      return [...asked].some(([request, document]) => request.isNavigationRequest() || document === now);
    },

    async kinds(at?: { x: number; y: number }, ask?: { since?: number; earlier?: boolean }): Promise<Kinds> {
      // One number for the look, also where the page it is asked on is another one by the time it answers.
      const look = ++looks;
      return again(() => page.evaluate(kindsOf, { at, look, since: ask?.since, earlier: ask?.earlier === true ? { testIdAttribute: opts.testIdAttribute } : undefined }));
    },
  };
}
