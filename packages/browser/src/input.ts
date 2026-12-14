import type { Session } from "./connection.ts";
import { macEditingCommands } from "./vendor/macEditingCommands.ts";
import { keypadLocation, USKeyboardLayout, type KeyboardLayout } from "./vendor/usKeyboardLayout.ts";

// A port of Playwright's Keyboard and Mouse (packages/playwright-core/src/server/input.ts and chromium/crInput.ts, Apache-2.0): the
// layout closure, the modifier bookkeeping and the macOS editing commands are theirs; the drag manager and the touchscreen are not here.

export type Modifier = "Alt" | "Control" | "Meta" | "Shift";
export type Button = "left" | "right" | "middle";

export interface KeyDescription {
  key: string;
  keyCode: number;
  keyCodeWithoutLocation: number;
  code: string;
  text: string;
  location: number;
  shifted?: KeyDescription;
}

const ALIASES = new Map<string, string[]>([["ShiftLeft", ["Shift"]], ["ControlLeft", ["Control"]], ["AltLeft", ["Alt"]], ["MetaLeft", ["Meta"]], ["Enter", ["\n", "\r"]]]);
const MODIFIERS: Modifier[] = ["Alt", "Control", "Meta", "Shift"];

function buildLayoutClosure(layout: KeyboardLayout): Map<string, KeyDescription> {
  const result = new Map<string, KeyDescription>();
  for (const [code, definition] of Object.entries(layout)) {
    const description: KeyDescription = { key: definition.key || "", keyCode: definition.keyCode || 0, keyCodeWithoutLocation: definition.keyCodeWithoutLocation || definition.keyCode || 0, code, text: definition.text || "", location: definition.location || 0 };
    if (definition.key.length === 1) description.text = description.key;
    let shifted: KeyDescription | undefined;
    if (definition.shiftKey !== undefined) {
      shifted = { ...description, key: definition.shiftKey, text: definition.shiftKey };
      if (definition.shiftKeyCode !== undefined) {
        shifted.keyCode = definition.shiftKeyCode;
        shifted.keyCodeWithoutLocation = definition.shiftKeyCode;
      }
    }
    result.set(code, { ...description, shifted });
    for (const alias of ALIASES.get(code) ?? []) result.set(alias, description);
    if (definition.location) continue;
    if (description.key.length === 1) result.set(description.key, description);
    if (shifted !== undefined) result.set(shifted.key, { ...shifted, shifted: undefined });
  }
  return result;
}

const LAYOUT = buildLayoutClosure(USKeyboardLayout);

const modifierMask = (modifiers: Set<Modifier>): number => (modifiers.has("Alt") ? 1 : 0) | (modifiers.has("Control") ? 2 : 0) | (modifiers.has("Meta") ? 4 : 0) | (modifiers.has("Shift") ? 8 : 0);
const buttonMask = (buttons: Set<Button>): number => (buttons.has("left") ? 1 : 0) | (buttons.has("right") ? 2 : 0) | (buttons.has("middle") ? 4 : 0);

export function resolveSmartModifier(key: string): string {
  return key === "ControlOrMeta" ? (process.platform === "darwin" ? "Meta" : "Control") : key;
}

/** `Shift+a`, `ControlOrMeta+a`, `+`: the modifiers and the key of a chord (a trailing `+` is the key itself). */
export function splitKeyChord(chord: string): { modifiers: string[]; key: string } {
  const tokens: string[] = [];
  let building = "";
  for (const char of chord) {
    if (char === "+" && building !== "") {
      tokens.push(building);
      building = "";
    } else building += char;
  }
  tokens.push(building);
  return { modifiers: tokens.slice(0, -1), key: tokens[tokens.length - 1] as string };
}

/** The US layout's description of a key name (`a`, `KeyA`, `Enter`, `ControlOrMeta`), shifted when Shift is held and the name shifts (`KeyA` does, `a` does not, as in Playwright). */
export function describeKey(key: string, shift: boolean): KeyDescription {
  const name = resolveSmartModifier(key);
  const description = LAYOUT.get(name);
  if (description === undefined) throw new Error(`Unknown key: "${name}"`);
  return shift && description.shifted !== undefined ? description.shifted : description;
}

export class Keyboard {
  readonly #session: Session;
  readonly #pressedModifiers = new Set<Modifier>();
  readonly #pressedKeys = new Set<string>();
  readonly #isMac = process.platform === "darwin";
  readonly #arriving: (press: () => Promise<void>) => Promise<void>;

  /** `arriving` runs the events of one press and may refuse a press that reached no page (the page's part: it knows its documents). */
  constructor(session: Session, arriving: (press: () => Promise<void>) => Promise<void> = (press) => press()) {
    this.#session = session;
    this.#arriving = arriving;
  }

  modifiers(): Set<Modifier> {
    return this.#pressedModifiers;
  }

  async down(key: string): Promise<void> {
    const d = this.#describe(key);
    const autoRepeat = this.#pressedKeys.has(d.code);
    this.#pressedKeys.add(d.code);
    if ((MODIFIERS as string[]).includes(d.key)) this.#pressedModifiers.add(d.key as Modifier);
    await this.#session.send("Input.dispatchKeyEvent", { type: d.text ? "keyDown" : "rawKeyDown", modifiers: modifierMask(this.#pressedModifiers), windowsVirtualKeyCode: d.keyCodeWithoutLocation, code: d.code, commands: this.#commands(d.code), key: d.key, text: d.text, unmodifiedText: d.text, autoRepeat, location: d.location, isKeypad: d.location === keypadLocation });
  }

  async up(key: string): Promise<void> {
    const d = this.#describe(key);
    if ((MODIFIERS as string[]).includes(d.key)) this.#pressedModifiers.delete(d.key as Modifier);
    this.#pressedKeys.delete(d.code);
    await this.#session.send("Input.dispatchKeyEvent", { type: "keyUp", modifiers: modifierMask(this.#pressedModifiers), key: d.key, windowsVirtualKeyCode: d.keyCodeWithoutLocation, code: d.code, location: d.location, isKeypad: d.location === keypadLocation });
  }

  /** Text as an input method would commit it: trusted `beforeinput` and `input` events, no key events. */
  async insertText(text: string): Promise<void> {
    await this.#session.send("Input.insertText", { text });
  }

  async type(text: string, o: { delay?: number } = {}): Promise<void> {
    for (const char of text) {
      if (LAYOUT.has(char)) await this.press(char, o);
      else {
        if (o.delay !== undefined) await new Promise((r) => setTimeout(r, o.delay));
        await this.insertText(char);
      }
    }
  }

  /** `Shift+a`, `ControlOrMeta+a`, `Enter`: the modifiers held around the key. */
  async press(key: string, o: { delay?: number } = {}): Promise<void> {
    const { modifiers, key: last } = splitKeyChord(key);
    await this.#arriving(async () => {
      for (const modifier of modifiers) await this.down(modifier);
      await this.down(last);
      if (o.delay !== undefined) await new Promise((r) => setTimeout(r, o.delay));
      await this.up(last);
      for (const modifier of modifiers.toReversed()) await this.up(modifier);
    });
  }

  #describe(key: string): KeyDescription {
    const description = describeKey(key, this.#pressedModifiers.has("Shift"));
    // With a modifier other than Shift held, no text is typed.
    if (this.#pressedModifiers.size > 1 || (!this.#pressedModifiers.has("Shift") && this.#pressedModifiers.size === 1)) return { ...description, text: "" };
    return description;
  }

  /** macOS editing commands of the shortcut (selectAll:, moveToBeginningOfLine: …), which headless Chrome on a Mac needs for its shortcuts. */
  #commands(code: string): string[] {
    if (!this.#isMac) return [];
    const parts: string[] = (["Shift", "Control", "Alt", "Meta"] as Modifier[]).filter((m) => this.#pressedModifiers.has(m));
    parts.push(code);
    const commands = macEditingCommands[parts.join("+")] ?? [];
    return (typeof commands === "string" ? [commands] : commands).filter((c) => !c.startsWith("insert")).map((c) => c.slice(0, -1));
  }
}

export class Mouse {
  readonly #session: Session;
  readonly #keyboard: Keyboard;
  x = 0;
  y = 0;
  /**
   * Set, a release is followed by a move to this point in the same breath, before the release is answered. A click that takes
   * away what it clicked leaves the pointer on what lay under it, which Chrome tells it is hovered at its next frame: a move
   * sent once the click was answered comes after that frame now and then, one sent with the release is in the page's queue first.
   */
  leaveTo: { x: number; y: number } | undefined;
  #lastButton: Button | "none" = "none";
  readonly #buttons = new Set<Button>();

  constructor(session: Session, keyboard: Keyboard) {
    this.#session = session;
    this.#keyboard = keyboard;
  }

  async move(x: number, y: number, o: { steps?: number } = {}): Promise<void> {
    // A whole number of steps, one at least: with none (0, a fraction under a half, no number) the mouse was said to be at the point and no move was sent.
    const steps = Math.max(1, Math.round(o.steps ?? 1) || 1);
    const fromX = this.x;
    const fromY = this.y;
    this.x = x;
    this.y = y;
    for (let i = 1; i <= steps; i++) {
      await this.#session.send("Input.dispatchMouseEvent", { type: "mouseMoved", button: this.#lastButton, buttons: buttonMask(this.#buttons), x: fromX + ((x - fromX) * i) / steps, y: fromY + ((y - fromY) * i) / steps, modifiers: modifierMask(this.#keyboard.modifiers()), force: this.#buttons.size > 0 ? 0.5 : 0 });
    }
  }

  async down(o: { button?: Button; clickCount?: number } = {}): Promise<void> {
    const button = o.button ?? "left";
    this.#lastButton = button;
    this.#buttons.add(button);
    await this.#session.send("Input.dispatchMouseEvent", { type: "mousePressed", button, buttons: buttonMask(this.#buttons), x: this.x, y: this.y, modifiers: modifierMask(this.#keyboard.modifiers()), clickCount: o.clickCount ?? 1, force: 0.5 });
  }

  async up(o: { button?: Button; clickCount?: number } = {}): Promise<void> {
    const button = o.button ?? "left";
    this.#lastButton = "none";
    this.#buttons.delete(button);
    const released = this.#session.send("Input.dispatchMouseEvent", { type: "mouseReleased", button, buttons: buttonMask(this.#buttons), x: this.x, y: this.y, modifiers: modifierMask(this.#keyboard.modifiers()), clickCount: o.clickCount ?? 1 });
    await (this.leaveTo === undefined ? released : Promise.all([released, this.move(this.leaveTo.x, this.leaveTo.y)]));
  }

  async click(x: number, y: number, o: { button?: Button; clickCount?: number; delay?: number } = {}): Promise<void> {
    await this.move(x, y);
    await this.down(o);
    if (o.delay !== undefined) await new Promise((r) => setTimeout(r, o.delay));
    await this.up(o);
  }

  /** A wheel event at the mouse's position (the viewport centre until it moved); scrolling happens afterwards, unawaited, as in Playwright. */
  async wheel(deltaX: number, deltaY: number): Promise<void> {
    await this.#session.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: this.x, y: this.y, modifiers: modifierMask(this.#keyboard.modifiers()), deltaX, deltaY });
  }
}
