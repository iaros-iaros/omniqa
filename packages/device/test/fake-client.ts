import { writeFile } from "node:fs/promises";
import { pngWithMarkers } from "../../core/test/png.ts";
import type { DeviceClient, DeviceDoctorResult, DeviceInfo, DeviceNode } from "../src/client.ts";

type Screen = "list" | "form" | "detail";
type Node = Omit<DeviceNode, "index" | "ref" | "parentIndex" | "depth"> & { children?: Node[]; onPress?: () => void; onFill?: (text: string) => void };

export interface FakeContactsOptions {
  /** The Add button is labelled "Add contact" instead: a replay of a recording made before the rename misses. */
  renamed?: boolean;
  doctor?: DeviceDoctorResult;
  devices?: DeviceInfo[];
  installed?: string[];
  /** Thrown by apps.open, e.g. to play DEVICE_NOT_FOUND. */
  openError?: Error;
  /** Screenshot pixels per point. Default 2. */
  density?: number;
  /** false: the snapshots carry no viewport, as on the macOS desktop. Default true. */
  viewport?: boolean;
  /** The node with this label is reported covered by an alert "Allow notifications?". */
  covered?: string;
  /** The node with this label has no rect. */
  unbounded?: string;
  /** Fields are a web page's in Safari: `fill` taps (focusing the field, expiring the refs) and then fails to clear, as agent-device does there; `type` fills the focused one. */
  webFields?: boolean;
}

export interface FakeContacts extends DeviceClient {
  /** Every client call in order, e.g. `snapshot -i`, `press e204`, `fill e305 "Ada"`, `open com.apple.MobileAddressBook relaunch`. */
  calls: string[];
  contacts: string[];
  screen: Screen;
  /** Snapshots taken so far; a snapshot's refs are `e<generation * 100 + index + 1>`, so a ref from an earlier one never resolves. */
  generation: number;
  /** The centre of a node of the latest snapshot, in points: where a model sees it once divided by the screenshot's scale. */
  pointOf(ref: string): { x: number; y: number } | undefined;
  /** Screenshot pixels per point, `density` of the options at first: raised between two screenshots, the screen grows, as a desktop app's window does. */
  density: number;
}

/** The screen in points: the snapshots' viewport. */
const SCREEN = { width: 390, height: 844 };
const field = (placeholder: string, identifier: string, get: () => string, set: (v: string) => void): Node => ({ kind: "text-field", type: "TextField", label: get() || placeholder, placeholder, identifier, value: get(), editable: true, enabled: true, onFill: set });
const text = (label: string): Node => ({ kind: "text", type: "StaticText", label, enabled: true });

/**
 * A Contacts-like app: a list with an Add button, a form with first and last name fields and Done, a detail screen. Like agent-device,
 * every snapshot mints fresh refs and an action with a ref from an older snapshot fails; the interactive view drops images and unlabelled
 * containers and renumbers. Labels follow iOS and Android: a filled text field's label is its text, an empty one's its placeholder.
 * The app's root spans the screen and every other node is a 44-point row under the one before; a screenshot marks each node of the
 * latest snapshot at the centre of its rect (`pngWithMarkers`), so a fake model reads its point off the screenshot.
 */
export function fakeContacts(o: FakeContactsOptions = {}): FakeContacts {
  const state = { contacts: ["John Appleseed", "Kate Bell"], screen: "list" as Screen, first: "", last: "", detail: "", generation: 0, open: false, density: o.density ?? 2 };
  const calls: string[] = [];
  let latest = new Map<string, Node>();
  /** The editable node the last press focused: what `type` writes into. */
  let focused: Node | undefined;

  const button = (label: string, onPress: () => void, extra: Partial<Node> = {}): Node => ({ kind: "button", type: "Button", label, enabled: true, onPress, ...extra });
  const cell = (name: string): Node => ({ kind: "cell", type: "Cell", label: name, enabled: true, onPress: () => { state.detail = name; state.screen = "detail"; }, children: [text(name)] });
  const saved = () => `${state.first} ${state.last}`.trim();

  /** The screen's layout: the root spans it, every other node takes the next 44-point row; the options' covered and unbounded nodes. */
  function laidOut(roots: Node[]): Node[] {
    let row = 0;
    const place = (node: Node, depth: number): Node => {
      const rect = depth === 0 ? { x: 0, y: 0, ...SCREEN } : { x: 0, y: 44 * row++, width: SCREEN.width, height: 44 };
      const placed: Node = { ...node, children: node.children?.map((child) => place(child, depth + 1)) };
      if (o.unbounded === undefined || node.label !== o.unbounded) placed.rect = rect;
      if (o.covered !== undefined && node.label === o.covered) {
        placed.interactionBlocked = "covered";
        placed.coveredBy = { kind: "alert", label: "Allow notifications?" };
      }
      return placed;
    };
    return roots.map((root) => place(root, 0));
  }

  function tree(): Node[] {
    const app = (children: Node[]): Node[] => laidOut([{ kind: "other", type: "Other", label: "Contacts", enabled: true, children }]);
    if (state.screen === "list") {
      return app([
        { kind: "navigation-bar", type: "NavigationBar", identifier: "Contacts", enabled: true, children: [button("Lists", () => undefined), button(o.renamed ? "Add contact" : "Add", () => { state.first = ""; state.last = ""; state.screen = "form"; }), text("Contacts")] },
        { kind: "search", type: "SearchField", label: "Search", placeholder: "Search", value: "", editable: true, enabled: true },
        { kind: "image", type: "Image", enabled: true },
        { kind: "collection", type: "CollectionView", enabled: true, hiddenContentBelow: state.contacts.length > 3, children: state.contacts.map(cell) },
      ]);
    }
    if (state.screen === "form") {
      return app([
        { kind: "navigation-bar", type: "NavigationBar", identifier: "New Contact", enabled: true, children: [button("Cancel", () => { state.screen = "list"; }), text("New Contact"), button("Done", () => { state.contacts.push(saved()); state.detail = saved(); state.screen = "detail"; }, { enabled: saved() !== "" })] },
        field("First name", "first-name", () => state.first, (v) => { state.first = v; }),
        field("Last name", "last-name", () => state.last, (v) => { state.last = v; }),
        button("add phone", () => undefined),
      ]);
    }
    return app([
      { kind: "navigation-bar", type: "NavigationBar", identifier: "Contact", enabled: true, children: [button("Contacts", () => { state.screen = "list"; }), button("Edit", () => undefined)] },
      { kind: "heading", type: "StaticText", label: state.detail, enabled: true },
      text("mobile"),
      button("message", () => undefined),
    ]);
  }

  /** agent-device's interactive view: no images, no unlabelled containers; their children move up. */
  const interactive = (node: Node): Node[] => {
    const children = (node.children ?? []).flatMap(interactive);
    if (node.kind === "image" || (node.kind === "collection" && node.label === undefined)) return children;
    return [{ ...node, children }];
  };

  function snapshot(interactiveOnly: boolean): DeviceNode[] {
    state.generation++;
    latest = new Map();
    const nodes: DeviceNode[] = [];
    const visit = (node: Node, parentIndex: number | undefined, depth: number) => {
      const index = nodes.length;
      const ref = `e${state.generation * 100 + index + 1}`;
      const fields = Object.fromEntries(Object.entries(node).filter(([k, v]) => k !== "children" && typeof v !== "function"));
      nodes.push({ ...fields, index, depth, ref, ...(parentIndex === undefined ? {} : { parentIndex }) });
      latest.set(ref, node);
      for (const child of node.children ?? []) visit(child, index, depth + 1);
    };
    const roots = tree();
    for (const root of interactiveOnly ? roots.flatMap(interactive) : roots) visit(root, undefined, 0);
    return nodes;
  }

  function resolve(ref: string): Node {
    if (!ref.startsWith("@")) throw new Error(`Invalid selector term "${ref}", expected key=value`);
    const node = latest.get(ref.slice(1));
    if (node === undefined) throw new Error(`ref ${ref} is not in the latest snapshot (refs expire with every snapshot)`);
    return node;
  }

  const client: FakeContacts = {
    calls,
    get contacts() {
      return state.contacts;
    },
    get screen() {
      return state.screen;
    },
    get generation() {
      return state.generation;
    },
    pointOf(ref) {
      const rect = latest.get(ref)?.rect;
      return rect === undefined ? undefined : { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    },
    get density() {
      return state.density;
    },
    set density(value: number) {
      state.density = value;
    },
    apps: {
      async open(a) {
        calls.push(`open ${a.url ?? a.app ?? ""}${a.relaunch ? " relaunch" : ""}`);
        if (o.openError !== undefined) throw o.openError;
        state.open = true;
        if (a.url !== undefined) state.screen = a.url.endsWith("/new") ? "form" : "list";
        else if (a.relaunch) state.screen = "list";
      },
      async close() {
        calls.push("close app");
      },
      async list() {
        return o.installed ?? ["Contacts (com.apple.MobileAddressBook)", "Settings (com.apple.Preferences)"];
      },
    },
    capture: {
      async snapshot(a) {
        calls.push(a?.interactiveOnly ? "snapshot -i" : "snapshot");
        if (!state.open) throw new Error("no app is open; call apps.open first");
        return { nodes: snapshot(a?.interactiveOnly === true), appName: "Contacts", appBundleId: "com.apple.MobileAddressBook", ...(o.viewport === false ? {} : { viewport: SCREEN }) };
      },
      async screenshot({ path, scale }) {
        calls.push(`screenshot${scale === undefined ? "" : ` scale ${scale}`}`);
        const f = state.density * (scale ?? 1);
        const marks = [...latest].flatMap(([ref, n]) => (n.rect === undefined ? [] : [{ ref: Number(ref.slice(1)), x: Math.round((n.rect.x + n.rect.width / 2) * f), y: Math.round((n.rect.y + n.rect.height / 2) * f) }]));
        await writeFile(path, pngWithMarkers(Math.round(SCREEN.width * f), Math.round(SCREEN.height * f), marks));
        return { path };
      },
    },
    interactions: {
      async press({ ref }) {
        calls.push(`press ${ref}`);
        const node = resolve(ref);
        if (node.enabled === false) throw new Error(`${node.label} is disabled`);
        focused = node.editable === true ? node : undefined;
        node.onPress?.();
      },
      async fill({ ref, text: value }) {
        calls.push(`fill ${ref} ${JSON.stringify(value)}`);
        const node = resolve(ref);
        if (node.onFill === undefined) throw new Error(`${node.label} is not editable`);
        if (o.webFields === true) {
          // agent-device tapped the field before giving up: it has the focus, and the tap expired the refs.
          focused = node;
          latest = new Map();
          throw new Error("no text input found at the provided coordinates to clear");
        }
        node.onFill(value);
      },
      async type({ text: value }) {
        calls.push(`type ${JSON.stringify(value)}`);
        if (focused?.onFill === undefined) throw new Error("nothing editable has the focus");
        focused.onFill(`${focused.value ?? ""}${value}`);
      },
      async scroll({ direction }) {
        calls.push(`scroll ${direction}`);
      },
    },
    command: {
      async wait(a) {
        if (a.timeoutMs !== undefined && a.quietMs === undefined) throw new Error("wait stable requires quietMs before timeoutMs.");
        calls.push(`wait stable${a.quietMs === undefined ? "" : ` ${a.quietMs}/${a.timeoutMs ?? ""}`}`);
      },
      async keyboard({ action }) {
        calls.push(`keyboard ${action}`);
      },
      async back() {
        calls.push("back");
        state.screen = "list";
      },
      async doctor() {
        return o.doctor ?? { status: "pass", summary: "No blockers found.", checks: [{ id: "device", status: "pass", summary: "1 booted" }] };
      },
    },
    devices: {
      async list() {
        return o.devices ?? [{ id: "SIM-1", name: "iPhone 16 Pro", booted: true }];
      },
    },
    sessions: {
      async close() {
        calls.push("close session");
        state.open = false;
      },
    },
  };
  return client;
}
