import type { Readable, Writable } from "node:stream";
import type { ProtocolMapping } from "devtools-protocol/types/protocol-mapping.js";

type Commands = ProtocolMapping.Commands;
type Events = ProtocolMapping.Events;
export type Command = keyof Commands;
export type Event = keyof Events;
export type Params<M extends Command> = Commands[M]["paramsType"][0];
export type Result<M extends Command> = Commands[M]["returnType"];
export type EventParams<E extends Event> = Events[E][0];

/** One line of the protocol in either direction; the transport frames it. */
export interface Transport {
  send(text: string): void;
  receive?: (text: string) => void;
  ended?: () => void;
  close(): void;
}

/** A command the browser refused (its code and message), or one left unanswered when the connection closed. */
export class ProtocolError extends Error {
  method: string;
  code: number | undefined;
  constructor(method: string, message: string, code?: number) {
    super(`${method}: ${message}`);
    this.name = "ProtocolError";
    this.method = method;
    this.code = code;
  }
}

let answerLimit = 0;
/**
 * From now on a command this process sends a browser is given up when no answer came within `ms` (0: wait, as before): the
 * page's script is busy for good, or something of the browser's own holds the page. For a command that has no deadline of its
 * own to end it (a crawl, a knowledge build, an MCP session): a test has its timeout, and an evaluation of its own may take as
 * long as that. ponytail: one limit for the process; a launch option when two browsers of one process need different ones.
 */
export function answerWithin(ms: number): void {
  // Whole milliseconds, and no more than a timer holds: one set for longer fires at once.
  answerLimit = Number.isFinite(ms) && ms > 0 ? Math.min(Math.max(1, Math.round(ms)), MAX_TIMER) : 0;
}
const MAX_TIMER = 2 ** 31 - 1;
/** The limit a variable gives (`OMNIQA_ANSWER_TIMEOUT`): its milliseconds, 0 for none; `fallback` when it is unset, empty or no number of them. */
export function answerLimitFrom(value: string | undefined, fallback: number): number {
  const ms = value === undefined || value.trim() === "" ? Number.NaN : Number(value);
  return Number.isFinite(ms) && ms >= 0 ? (ms === 0 ? 0 : Math.min(Math.max(1, Math.round(ms)), MAX_TIMER)) : fallback;
}
/** The command's answer, or the limit's error. */
export function answered<T>(method: string, answer: Promise<T>): Promise<T> {
  const limit = answerLimit;
  if (limit <= 0) return answer;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProtocolError(method, `no answer within ${limit} ms: the page's script is busy, or something of the browser's own holds the page`)), limit);
  });
  return Promise.race([answer, late]).finally(() => clearTimeout(timer));
}

/** A target's own view of the connection: commands and events carry its session id. */
export interface Session {
  id: string;
  send<M extends Command>(method: M, params?: Params<M>): Promise<Result<M>>;
  on<E extends Event>(event: E, handler: (params: EventParams<E>) => void): () => void;
}

interface Pending {
  method: string;
  sessionId: string | undefined;
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
}
type Handler = (params: unknown) => void;
interface Message {
  id?: number;
  method?: string;
  params?: unknown;
  sessionId?: string;
  result?: unknown;
  error?: { code: number; message: string };
}

const CLOSED = "the browser connection closed";

/** One DevTools connection: numbered commands answered by id, events routed by session (flat mode: `Target.attachToTarget` with `flatten: true`), every pending command rejected when the transport goes. */
export class Connection {
  #transport: Transport;
  #id = 0;
  #pending = new Map<number, Pending>();
  #handlers = new Map<string, Set<Handler>>();
  #closed: string | undefined;
  /** Sessions whose target crashed: their commands are refused with the reason, since the renderer would never answer. */
  #failed = new Map<string, string>();
  /** Called once, with the reason, when the connection closes from either side. */
  ended: ((reason: string) => void) | undefined;

  constructor(transport: Transport) {
    this.#transport = transport;
    transport.receive = (text) => this.#receive(text);
    transport.ended = () => this.#close(CLOSED);
  }

  get closed(): boolean {
    return this.#closed !== undefined;
  }

  send<M extends Command>(method: M, params?: Params<M>, sessionId?: string): Promise<Result<M>> {
    if (this.#closed !== undefined) return Promise.reject(new ProtocolError(method, this.#closed));
    const failed = sessionId === undefined ? undefined : this.#failed.get(sessionId);
    if (failed !== undefined) return Promise.reject(new ProtocolError(method, failed));
    const id = ++this.#id;
    return answered(
      method,
      new Promise<Result<M>>((resolve, reject) => {
        this.#pending.set(id, { method, sessionId, resolve: resolve as (result: unknown) => void, reject });
        this.#transport.send(JSON.stringify({ id, method, params: params ?? {}, ...(sessionId === undefined ? {} : { sessionId }) }));
      }),
    );
  }

  /** Subscribe to an event of one session (or the browser's own when `sessionId` is undefined); returns the unsubscribe. */
  on<E extends Event>(event: E, handler: (params: EventParams<E>) => void, sessionId?: string): () => void {
    const key = `${sessionId ?? ""}\n${event}`;
    let handlers = this.#handlers.get(key);
    if (handlers === undefined) {
      handlers = new Set();
      this.#handlers.set(key, handlers);
    }
    handlers.add(handler as Handler);
    return () => void handlers.delete(handler as Handler);
  }

  session(id: string): Session {
    return { id, send: (method, params) => this.send(method, params, id), on: (event, handler) => this.on(event, handler, id) };
  }

  /** The session's target crashed (Inspector.targetCrashed) or is gone (Target.detachedFromTarget): its pending commands are rejected with `reason` and later ones refused. */
  failSession(sessionId: string, reason: string): void {
    this.#failed.set(sessionId, reason);
    for (const [id, pending] of this.#pending) {
      if (pending.sessionId !== sessionId) continue;
      this.#pending.delete(id);
      pending.reject(new ProtocolError(pending.method, reason));
    }
  }

  close(reason = "closed"): void {
    this.#close(reason);
    this.#transport.close();
  }

  #receive(text: string): void {
    let message: Message;
    try {
      message = JSON.parse(text) as Message;
    } catch {
      this.#close(`the browser sent something that is not JSON: ${text.slice(0, 80)}`);
      return;
    }
    if (message.id !== undefined) {
      const pending = this.#pending.get(message.id);
      if (pending === undefined) return;
      this.#pending.delete(message.id);
      if (message.error !== undefined) pending.reject(new ProtocolError(pending.method, message.error.message, message.error.code));
      else pending.resolve(message.result);
    } else if (message.method !== undefined) {
      for (const handler of this.#handlers.get(`${message.sessionId ?? ""}\n${message.method}`) ?? []) {
        try {
          handler(message.params);
        } catch (err) {
          // A handler that throws is a bug in the driver: the connection ends naming it, the process does not.
          this.#close(`a ${message.method} handler threw: ${(err as Error).message}`);
          return;
        }
      }
    }
  }

  #close(reason: string): void {
    if (this.#closed !== undefined) return;
    this.#closed = reason;
    for (const pending of this.#pending.values()) pending.reject(new ProtocolError(pending.method, reason));
    this.#pending.clear();
    this.ended?.(reason);
  }
}

/** Chromium's `--remote-debugging-pipe`: JSON messages ended by `\0`, written to the browser's file descriptor 3 and read from its 4. */
export class PipeTransport implements Transport {
  receive?: (text: string) => void;
  ended?: () => void;
  #write: Writable;
  #buffer = "";

  constructor(write: Writable, read: Readable) {
    this.#write = write;
    read.setEncoding("utf8");
    read.on("data", (chunk: string) => this.#feed(chunk));
    read.on("close", () => this.ended?.());
    read.on("error", () => this.ended?.());
    write.on("error", () => this.ended?.());
  }

  send(text: string): void {
    this.#write.write(`${text}\0`);
  }

  close(): void {
    if (!this.#write.destroyed) this.#write.end();
  }

  #feed(chunk: string): void {
    // Only the new chunk is scanned for the terminator, so a multi-megabyte screenshot arriving in small chunks stays linear.
    let end = chunk.indexOf("\0");
    if (end < 0) {
      this.#buffer += chunk;
      return;
    }
    let start = 0;
    while (end >= 0) {
      this.receive?.(this.#buffer + chunk.slice(start, end));
      this.#buffer = "";
      start = end + 1;
      end = chunk.indexOf("\0", start);
    }
    this.#buffer = chunk.slice(start);
  }
}

/** A browser's DevTools WebSocket (`--remote-debugging-port`, Chrome on Android over adb): Bun's own WebSocket, text frames. */
export class WebSocketTransport implements Transport {
  receive?: (text: string) => void;
  ended?: () => void;
  #socket: WebSocket;

  constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.addEventListener("message", (event) => this.receive?.(String(event.data)));
    socket.addEventListener("close", () => this.ended?.());
    socket.addEventListener("error", () => this.ended?.());
  }

  /** `timeout` ms for the socket to open: a browser that printed its address and then says nothing would hold its caller for good. */
  static connect(url: string, timeout = 30_000): Promise<WebSocketTransport> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      const timer = setTimeout(() => {
        reject(new Error(`${url} did not open within ${timeout} ms`));
        socket.close();
      }, timeout);
      socket.addEventListener("open", () => (clearTimeout(timer), resolve(new WebSocketTransport(socket))), { once: true });
      socket.addEventListener("error", () => (clearTimeout(timer), reject(new Error(`could not connect to ${url}`))), { once: true });
    });
  }

  send(text: string): void {
    this.#socket.send(text);
  }

  close(): void {
    this.#socket.close();
  }
}
