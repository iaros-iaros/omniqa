// WebDriver BiDi's script values: what a function's arguments become on the wire (LocalValue) and what comes back (RemoteValue).
// The shapes follow https://w3c.github.io/webdriver-bidi/#module-script; the port is OmniQA's own, where Playwright carries Puppeteer's
// bidiSerializer.ts and bidiDeserializer.ts.

export interface RemoteValue {
  type: string;
  value?: unknown;
  handle?: string;
  sharedId?: string;
  internalId?: string;
}

export interface ExceptionDetails {
  text: string;
  columnNumber?: number;
  lineNumber?: number;
  exception?: RemoteValue;
  stackTrace?: { callFrames: { functionName: string; url: string; lineNumber: number; columnNumber: number }[] };
}

export type EvaluateResult = { type: "success"; realm: string; result: RemoteValue } | { type: "exception"; realm: string; exceptionDetails: ExceptionDetails };

type LocalValue = { type: string; value?: unknown };

/** A JavaScript value as a BiDi LocalValue: JSON-like values, Date, RegExp, Map and Set; functions and the rest travel as undefined. */
export function serialize(value: unknown): LocalValue {
  if (value === undefined) return { type: "undefined" };
  if (value === null) return { type: "null" };
  switch (typeof value) {
    case "string":
      return { type: "string", value };
    case "boolean":
      return { type: "boolean", value };
    case "bigint":
      return { type: "bigint", value: value.toString() };
    case "number":
      if (Number.isNaN(value)) return { type: "number", value: "NaN" };
      if (Object.is(value, -0)) return { type: "number", value: "-0" };
      if (value === Number.POSITIVE_INFINITY) return { type: "number", value: "Infinity" };
      if (value === Number.NEGATIVE_INFINITY) return { type: "number", value: "-Infinity" };
      return { type: "number", value };
    case "object":
      if (Array.isArray(value)) return { type: "array", value: value.map(serialize) };
      if (value instanceof Date) return { type: "date", value: value.toISOString() };
      if (value instanceof RegExp) return { type: "regexp", value: { pattern: value.source, flags: value.flags } };
      if (value instanceof Map) return { type: "map", value: [...value].map(([k, v]) => [typeof k === "string" ? k : serialize(k), serialize(v)]) };
      if (value instanceof Set) return { type: "set", value: [...value].map(serialize) };
      return { type: "object", value: Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, serialize(v)]) };
    default:
      return { type: "undefined" };
  }
}

/**
 * A RemoteValue as a JavaScript value: the primitives, arrays, objects, maps, sets, dates and regexps; a node, a window, a function
 * or anything else without a value is undefined. An object that appears twice in one result comes once with its value and then by
 * `internalId` alone, so one call keeps what it saw (the snapshot's rows share their frame array this way).
 */
export function deserialize(remote: RemoteValue, seen = new Map<string, unknown>()): unknown {
  if (remote.internalId !== undefined && remote.value === undefined && seen.has(remote.internalId)) return seen.get(remote.internalId);
  const keep = <T>(value: T): T => {
    if (remote.internalId !== undefined) seen.set(remote.internalId, value);
    return value;
  };
  switch (remote.type) {
    case "undefined":
    case "null":
      return remote.type === "null" ? null : undefined;
    case "string":
    case "boolean":
      return remote.value;
    case "bigint":
      return BigInt(remote.value as string);
    case "number": {
      const v = remote.value;
      return v === "NaN" ? Number.NaN : v === "-0" ? -0 : v === "Infinity" ? Number.POSITIVE_INFINITY : v === "-Infinity" ? Number.NEGATIVE_INFINITY : v;
    }
    case "array":
    case "set":
    case "nodelist":
    case "htmlcollection": {
      if (remote.value === undefined) return undefined;
      const out = keep<unknown[]>([]);
      for (const item of remote.value as RemoteValue[]) out.push(deserialize(item, seen));
      return remote.type === "set" ? new Set(out) : out;
    }
    case "object": {
      if (remote.value === undefined) return undefined;
      const out = keep<Record<string, unknown>>({});
      for (const [k, v] of remote.value as [string | RemoteValue, RemoteValue][]) out[typeof k === "string" ? k : String(deserialize(k, seen))] = deserialize(v, seen);
      return out;
    }
    case "map": {
      if (remote.value === undefined) return undefined;
      const out = keep(new Map<unknown, unknown>());
      for (const [k, v] of remote.value as [string | RemoteValue, RemoteValue][]) out.set(typeof k === "string" ? k : deserialize(k, seen), deserialize(v, seen));
      return out;
    }
    case "date":
      return keep(new Date(remote.value as string));
    case "regexp": {
      const { pattern, flags } = remote.value as { pattern: string; flags?: string };
      return keep(new RegExp(pattern, flags));
    }
    default:
      return undefined;
  }
}

/** Error objects of the page as Playwright's exceptionToError makes them: the name and message from the text (`TypeError: x is not a function`), the stack from the call frames. */
export function exceptionToError(details: ExceptionDetails): Error {
  const text = details.text ?? "";
  const m = /^([\w$.]+(?:Error)?): ([\s\S]*)$/.exec(text);
  const err = new Error(m === null ? text : m[2]);
  err.name = m === null ? "Error" : (m[1] as string);
  const frames = details.stackTrace?.callFrames ?? [];
  if (frames.length > 0) err.stack = `${text}\n${frames.map((f) => `    at ${f.functionName || "<anonymous>"} (${f.url}:${f.lineNumber + 1}:${f.columnNumber + 1})`).join("\n")}`;
  return err;
}
