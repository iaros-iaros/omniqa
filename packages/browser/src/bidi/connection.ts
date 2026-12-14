import { answered, ProtocolError, type Transport } from "../connection.ts";

type Handler = (params: any) => void;

interface Message {
  id?: number;
  type?: "success" | "error" | "event";
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: string;
  message?: string;
}

const CLOSED = "the browser connection closed";

/**
 * One WebDriver BiDi session over a WebSocket: numbered commands answered by id (`success` or `error`), events (`event`) handed to
 * the handlers of their method, every pending command rejected when the transport goes. There is no session id: the caller routes
 * an event to its page by the browsing context in its params.
 */
export class BidiConnection {
  #transport: Transport;
  #id = 0;
  #pending = new Map<number, { method: string; resolve: (result: unknown) => void; reject: (err: Error) => void }>();
  #handlers = new Map<string, Set<Handler>>();
  #closed: string | undefined;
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

  send<R = unknown>(method: string, params: Record<string, unknown> = {}): Promise<R> {
    if (this.#closed !== undefined) return Promise.reject(new ProtocolError(method, this.#closed));
    const id = ++this.#id;
    return answered(
      method,
      new Promise<R>((resolve, reject) => {
        this.#pending.set(id, { method, resolve: resolve as (result: unknown) => void, reject });
        this.#transport.send(JSON.stringify({ id, method, params }));
      }),
    );
  }

  /** Subscribe to an event by its method (`browsingContext.load`); returns the unsubscribe. */
  on(method: string, handler: Handler): () => void {
    let handlers = this.#handlers.get(method);
    if (handlers === undefined) {
      handlers = new Set();
      this.#handlers.set(method, handlers);
    }
    handlers.add(handler);
    return () => void handlers.delete(handler);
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
    if (message.type === "event" && message.method !== undefined) {
      for (const handler of this.#handlers.get(message.method) ?? []) {
        try {
          handler(message.params);
        } catch (err) {
          // A handler that throws is a bug in the driver: the connection ends naming it, the process does not.
          this.#close(`a ${message.method} handler threw: ${(err as Error).message}`);
          return;
        }
      }
      return;
    }
    if (message.id === undefined) return;
    const pending = this.#pending.get(message.id);
    if (pending === undefined) return;
    this.#pending.delete(message.id);
    if (message.type === "error") pending.reject(new ProtocolError(pending.method, `${message.error}: ${message.message}`));
    else pending.resolve(message.result);
  }

  #close(reason: string): void {
    if (this.#closed !== undefined) return;
    this.#closed = reason;
    for (const pending of this.#pending.values()) pending.reject(new ProtocolError(pending.method, reason));
    this.#pending.clear();
    this.ended?.(reason);
  }
}
