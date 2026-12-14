import type { Protocol } from "devtools-protocol";
import type { Session } from "./connection.ts";
import type { FrameBase, NetworkLike, PageBase } from "./model.ts";

// The redirect chain and the extra-info alignment are ported from Playwright's crNetworkManager.ts (packages/playwright-core/src/server/chromium,
// Apache-2.0, Copyright (c) Microsoft Corporation); see NOTICE. The request and response objects carry what packages/web reads of Playwright's;
// they are built from a neutral payload, so the BiDi network manager (bidi/network.ts) makes the same objects.

export type ResourceType = "document" | "stylesheet" | "image" | "media" | "font" | "script" | "texttrack" | "xhr" | "fetch" | "eventsource" | "websocket" | "manifest" | "ping" | "cspreport" | "other";

const TYPES: Partial<Record<Protocol.Network.ResourceType, ResourceType>> = { Document: "document", Stylesheet: "stylesheet", Image: "image", Media: "media", Font: "font", Script: "script", TextTrack: "texttrack", XHR: "xhr", Fetch: "fetch", EventSource: "eventsource", WebSocket: "websocket", Manifest: "manifest", Ping: "ping", CSPViolationReport: "cspreport" };

/** Header names lower-cased, as Playwright's `headers()` answers them. */
export function lower(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
}

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T) => void;
  settled = false;
  constructor() {
    this.promise = new Promise<T>((resolve) => {
      this.resolve = (value) => {
        this.settled = true;
        resolve(value);
      };
    });
  }
}

/** What a driver knows of a request when it starts. */
export interface RequestInit {
  id: string;
  url: string;
  method: string;
  headers: Record<string, string>;
  postData?: string;
  resourceType: ResourceType;
  /** Monotonic seconds and wall-clock seconds at the start. */
  timestamp: number;
  wallTime: number;
}

/** What a driver knows of a response when its headers arrive, and how to fetch its body once it finished. */
export interface ResponseInit {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  fromServiceWorker?: boolean;
  body(): Promise<Buffer>;
}

/** One request of the page, as `page.on("request")` and the netmap read it. */
export class Request {
  readonly id: string;
  readonly #frame: FrameBase;
  readonly #url: string;
  readonly #method: string;
  readonly #headers: Record<string, string>;
  readonly #postData: string | undefined;
  readonly #resourceType: ResourceType;
  /** Monotonic seconds and wall-clock seconds at the start. */
  readonly timestamp: number;
  readonly wallTime: number;
  readonly documentId: string | undefined;
  readonly #redirectedFrom: Request | null;
  redirectedToRequest: Request | null = null;
  /** The browser's own favicon fetch (or a redirect of it): Playwright keeps it out of every event and out of networkidle. */
  readonly favicon: boolean;
  readonly #response = new Deferred<Response | null>();
  readonly #raw = new Deferred<Record<string, string>>();
  readonly #finished = new Deferred<void>();
  #failure: string | null = null;
  /** Milliseconds from the start to the end of the response, -1 while in flight. */
  responseEnd = -1;

  constructor(frame: FrameBase, init: RequestInit, redirectedFrom: Request | null, documentId: string | undefined) {
    this.id = init.id;
    this.#frame = frame;
    this.#url = init.url;
    this.#method = init.method;
    this.#headers = lower(init.headers);
    this.#postData = init.postData;
    this.#resourceType = init.resourceType;
    this.timestamp = init.timestamp;
    this.wallTime = init.wallTime;
    this.documentId = documentId;
    this.#redirectedFrom = redirectedFrom;
    this.favicon = this.#url.endsWith("/favicon.ico") || redirectedFrom?.favicon === true;
    if (redirectedFrom !== null) redirectedFrom.redirectedToRequest = this;
  }

  url(): string {
    return this.#url;
  }

  method(): string {
    return this.#method;
  }

  resourceType(): ResourceType {
    return this.#resourceType;
  }

  frame(): FrameBase {
    return this.#frame;
  }

  isNavigationRequest(): boolean {
    return this.documentId !== undefined;
  }

  postData(): string | null {
    return this.#postData ?? null;
  }

  /** The headers the browser knew when it issued the request, names lower-cased; on Chrome `cookie` and `user-agent` only reach `allHeaders()`. */
  headers(): Record<string, string> {
    return { ...this.#headers };
  }

  /** The headers as sent on the wire (Chrome's Network.requestWillBeSentExtraInfo), lower-cased; the provisional ones when the browser sent no more. */
  allHeaders(): Promise<Record<string, string>> {
    return this.#raw.promise;
  }

  setRawHeaders(headers: Record<string, string> | null): void {
    if (!this.#raw.settled) this.#raw.resolve(headers === null ? this.headers() : lower(headers));
  }

  redirectedFrom(): Request | null {
    return this.#redirectedFrom;
  }

  redirectedTo(): Request | null {
    return this.redirectedToRequest;
  }

  /** The response, once received; null when the request failed before one. */
  response(): Promise<Response | null> {
    return this.#response.promise;
  }

  existingResponse(): Response | null {
    return this.#existing;
  }

  #existing: Response | null = null;

  resolveResponse(response: Response | null): void {
    if (response !== null) this.#existing = response;
    if (!this.#response.settled) this.#response.resolve(response);
  }

  failure(): { errorText: string } | null {
    return this.#failure === null ? null : { errorText: this.#failure };
  }

  setFailure(text: string): void {
    this.#failure = text;
  }

  finished(): Promise<void> {
    return this.#finished.promise;
  }

  finish(): void {
    this.#finished.resolve();
  }

  /** ponytail: startTime and responseEnd, what the netmap reads; the phases Playwright fills from Network.Response.timing are -1 until something reads them. */
  timing(): { startTime: number; domainLookupStart: number; domainLookupEnd: number; connectStart: number; secureConnectionStart: number; connectEnd: number; requestStart: number; responseStart: number; responseEnd: number } {
    return { startTime: this.wallTime * 1000, domainLookupStart: -1, domainLookupEnd: -1, connectStart: -1, secureConnectionStart: -1, connectEnd: -1, requestStart: -1, responseStart: -1, responseEnd: this.responseEnd };
  }

  /** Body sizes in bytes once the request finished: the response's transfer size less its headers (the extra info's text, or Playwright's estimate from the headers without it). ponytail: requestHeadersSize is 0 (Playwright sums the extra-info request headers); nothing reads it. */
  async sizes(): Promise<{ requestBodySize: number; requestHeadersSize: number; responseBodySize: number; responseHeadersSize: number }> {
    await this.finished();
    const response = this.#existing;
    const responseHeadersSize = response === null ? 0 : response.headersSize || response.estimatedHeadersSize();
    return { requestBodySize: this.#postData === undefined ? 0 : Buffer.byteLength(this.#postData), requestHeadersSize: 0, responseBodySize: response === null || response.transferSize === null ? 0 : Math.max(0, response.transferSize - responseHeadersSize), responseHeadersSize };
  }
}

export class Response {
  readonly #request: Request;
  readonly #status: number;
  readonly #statusText: string;
  readonly #headers: Record<string, string>;
  readonly #fetchBody: () => Promise<Buffer>;
  readonly #raw = new Deferred<Record<string, string>>();
  readonly fromServiceWorker: boolean;
  /** The response headers' size on the wire when the browser says (Chrome's responseReceivedExtraInfo headersText, BiDi's headersSize); 0 otherwise. */
  headersSize = 0;
  /** The bytes received for headers and body; null for a redirect or a failure. */
  transferSize: number | null = null;
  #body: Promise<Buffer> | undefined;

  constructor(request: Request, init: ResponseInit) {
    this.#request = request;
    this.#status = init.status;
    this.#statusText = init.statusText;
    this.#headers = lower(init.headers);
    this.#fetchBody = init.body;
    this.fromServiceWorker = init.fromServiceWorker === true;
  }

  request(): Request {
    return this.#request;
  }

  /** Playwright's responseHeadersSize: the status line and the headers as HTTP/1.1 would carry them. */
  estimatedHeadersSize(): number {
    return 4 + 8 + 3 + this.#statusText.length + Object.entries(this.#headers).reduce((sum, [name, value]) => sum + name.length + value.length + 4, 0) + 2;
  }

  status(): number {
    return this.#status;
  }

  statusText(): string {
    return this.#statusText;
  }

  ok(): boolean {
    return this.#status === 0 || (this.#status >= 200 && this.#status <= 299);
  }

  url(): string {
    return this.#request.url();
  }

  headers(): Record<string, string> {
    return { ...this.#headers };
  }

  /** The headers as received on the wire (Chrome's Network.responseReceivedExtraInfo: `set-cookie` included), lower-cased. */
  allHeaders(): Promise<Record<string, string>> {
    return this.#raw.promise;
  }

  setRawHeaders(headers: Record<string, string> | null): void {
    if (!this.#raw.settled) this.#raw.resolve(headers === null ? this.headers() : lower(headers));
  }

  /** The body, once the response finished loading (the browser keeps it until the page navigates). */
  body(): Promise<Buffer> {
    this.#body ??= (async () => {
      // A chain shares one request id, so the browser would answer with the last hop's body.
      if (this.#status >= 300 && this.#status <= 399) throw new Error("Response body is unavailable for redirect responses");
      await this.#request.finished();
      return this.#fetchBody();
    })();
    return this.#body;
  }

  async text(): Promise<string> {
    return (await this.body()).toString("utf8");
  }

  async json(): Promise<unknown> {
    return JSON.parse(await this.text()) as unknown;
  }

  finished(): Promise<void> {
    return this.#request.finished();
  }
}

/** An answer no document comes of (204 No Content, 205 Reset Content): a navigation that asked for one ends as an aborted request on both browsers, and nothing failed. */
export const noDocument = (response: Response | null): boolean => response?.status() === 204 || response?.status() === 205;

/** The out-of-band extra-info events of one request id, aligned by index to its requests and responses (Playwright's ResponseExtraInfoTracker). */
interface ExtraInfo {
  requests: (Protocol.Network.RequestWillBeSentExtraInfoEvent | undefined)[];
  responses: (Protocol.Network.ResponseReceivedExtraInfoEvent | undefined)[];
  seen: Response[];
  finished: boolean;
  servedFromCache: boolean;
}

/** How long after loadingFinished a response waits for extra info that is not coming before its provisional headers stand in. */
const EXTRA_INFO_GRACE = 200;

/**
 * Network.* of one page: requests by id, redirect chains, raw headers, bodies, the in-flight counter, the page's request and
 * response events. Of every session of the page (`addSession`), in one table by request id, as Playwright's crNetworkManager
 * keeps it: the document of an out-of-process iframe is asked for in its parent's session and answered in its own, under one id.
 */
export class NetworkManager implements NetworkLike {
  readonly #page: PageBase;
  readonly #session: Session;
  readonly #requests = new Map<string, Request>();
  /** The session that last spoke of a request: where its body is. */
  readonly #spoke = new WeakMap<Request, Session>();
  /** The document request of each navigation, by loader id, the last of its redirect chain. */
  readonly #documents = new Map<string, Request>();
  readonly #extra = new Map<string, ExtraInfo>();

  constructor(page: PageBase, session: Session) {
    this.#page = page;
    this.#session = session;
    this.addSession(session);
  }

  /** The network events of one more session of the page (an out-of-process iframe's); returns what ends the listening. */
  addSession(session: Session): (() => void)[] {
    const heard = (requestId: string): void => {
      const request = this.#requests.get(requestId);
      if (request !== undefined) this.#spoke.set(request, session);
    };
    return [
      session.on("Network.requestWillBeSent", (e) => {
        this.#onRequestWillBeSent(e);
        heard(e.requestId);
      }),
      session.on("Network.requestWillBeSentExtraInfo", (e) => {
        const info = this.#info(e.requestId);
        info.requests.push(e);
        this.#patch(info, info.requests.length - 1);
        this.#checkFinished(e.requestId, info);
      }),
      session.on("Network.requestServedFromCache", (e) => {
        this.#info(e.requestId).servedFromCache = true;
      }),
      session.on("Network.responseReceived", (e) => {
        heard(e.requestId);
        this.#onResponseReceived(e);
      }),
      session.on("Network.responseReceivedExtraInfo", (e) => {
        const info = this.#info(e.requestId);
        info.responses.push(e);
        this.#patch(info, info.responses.length - 1);
        this.#checkFinished(e.requestId, info);
      }),
      session.on("Network.loadingFinished", (e) => {
        heard(e.requestId);
        this.#onLoadingFinished(e);
      }),
      session.on("Network.loadingFailed", (e) => this.#onLoadingFailed(e)),
    ];
  }

  enable(session = this.#session): Promise<unknown> {
    return session.send("Network.enable");
  }

  document(loaderId: string): Request | undefined {
    return this.#documents.get(loaderId);
  }

  /**
   * A frame's document is gone (the frame was removed, it moved to a process of its own, the page closed or crashed): what
   * that document asked for and has not got ends with it, so the in-flight counter lets it go and what awaited it settles.
   * `keep` is the request of the document a frame that moved is on its way to: it ends in the frame's new session.
   * ponytail: they are reported finished with no response, not failed, since Chrome's later loadingFailed for a removed frame's
   * request finds nothing to attach to.
   */
  abandonFrame(frameId: string, keep?: string): void {
    for (const [id, request] of this.#requests) {
      if (request.frame().id !== frameId || id === keep) continue;
      this.#requests.delete(id);
      request.resolveResponse(null);
      request.setRawHeaders(null);
      request.existingResponse()?.setRawHeaders(null);
      request.finish();
      this.#page.requestFinished(id);
      this.#page.emit("requestfinished", request);
    }
  }

  prune(loaderIds: Set<string>): void {
    for (const id of this.#documents.keys()) if (!loaderIds.has(id)) this.#documents.delete(id);
  }

  #info(requestId: string): ExtraInfo {
    let info = this.#extra.get(requestId);
    if (info === undefined) {
      info = { requests: [], responses: [], seen: [], finished: false, servedFromCache: false };
      this.#extra.set(requestId, info);
    }
    return info;
  }

  #onRequestWillBeSent(e: Protocol.Network.RequestWillBeSentEvent): void {
    if (e.request.url.startsWith("data:")) return;
    let redirectedFrom: Request | null = null;
    if (e.redirectResponse !== undefined) {
      const previous = this.#requests.get(e.requestId);
      if (previous !== undefined) {
        this.#handleRedirect(previous, e.redirectResponse, e.timestamp, e.redirectHasExtraInfo === true);
        redirectedFrom = previous;
      }
    }
    const frame = e.frameId === undefined ? undefined : this.#page.frame(e.frameId);
    if (frame === undefined) return;
    const documentId = e.requestId === e.loaderId && e.type === "Document" ? e.loaderId : undefined;
    const request = new Request(frame, { id: e.requestId, url: e.request.url, method: e.request.method, headers: e.request.headers, ...(e.request.postData === undefined ? {} : { postData: e.request.postData }), resourceType: TYPES[e.type ?? "Other"] ?? "other", timestamp: e.timestamp, wallTime: e.wallTime }, redirectedFrom, documentId);
    this.#requests.set(e.requestId, request);
    if (documentId !== undefined) {
      this.#documents.set(documentId, request);
      frame.pendingDocumentId = documentId;
    }
    if (request.favicon) return;
    // Event sources stay out of networkidle, as in Playwright; websockets have their own events and never enter.
    if (request.resourceType() !== "eventsource") this.#page.requestStarted(e.requestId);
    this.#page.emit("request", request);
  }

  #createResponse(request: Request, payload: Protocol.Network.Response, hasExtraInfo: boolean): Response {
    const response = new Response(request, {
      status: payload.status,
      statusText: payload.statusText,
      headers: payload.headers,
      fromServiceWorker: payload.fromServiceWorker === true,
      body: async () => {
        const { body, base64Encoded } = await (this.#spoke.get(request) ?? this.#session).send("Network.getResponseBody", { requestId: request.id });
        return Buffer.from(body, base64Encoded ? "base64" : "utf8");
      },
    });
    const info = this.#extra.get(request.id);
    if (!hasExtraInfo || info?.servedFromCache === true) {
      request.setRawHeaders(null);
      response.setRawHeaders(null);
    } else {
      const tracked = this.#info(request.id);
      tracked.seen.push(response);
      this.#patch(tracked, tracked.seen.length - 1);
    }
    return response;
  }

  #handleRedirect(request: Request, payload: Protocol.Network.Response, timestamp: number, hasExtraInfo: boolean): void {
    const response = this.#createResponse(request, payload, hasExtraInfo);
    request.responseEnd = (timestamp - request.timestamp) * 1000;
    this.#requests.delete(request.id);
    request.resolveResponse(response);
    request.finish();
    this.#page.requestFinished(request.id);
    if (request.favicon) return;
    this.#page.emit("response", response);
    this.#page.emit("requestfinished", request);
  }

  #onResponseReceived(e: Protocol.Network.ResponseReceivedEvent): void {
    const request = this.#requests.get(e.requestId);
    if (request === undefined) return;
    const response = this.#createResponse(request, e.response, e.hasExtraInfo);
    request.resolveResponse(response);
    if (!request.favicon) this.#page.emit("response", response);
  }

  #onLoadingFinished(e: Protocol.Network.LoadingFinishedEvent): void {
    const info = this.#extra.get(e.requestId);
    if (info !== undefined) {
      info.finished = true;
      this.#checkFinished(e.requestId, info);
    }
    const request = this.#requests.get(e.requestId);
    if (request === undefined) return;
    const response = request.existingResponse();
    if (response !== null) response.transferSize = e.encodedDataLength;
    request.responseEnd = Math.round((e.timestamp - request.timestamp) * 1000);
    this.#requests.delete(e.requestId);
    request.resolveResponse(null);
    request.finish();
    this.#page.requestFinished(e.requestId);
    if (!request.favicon) this.#page.emit("requestfinished", request);
  }

  #onLoadingFailed(e: Protocol.Network.LoadingFailedEvent): void {
    const info = this.#extra.get(e.requestId);
    if (info !== undefined) {
      info.finished = true;
      this.#checkFinished(e.requestId, info);
    }
    const request = this.#requests.get(e.requestId);
    if (request === undefined) return;
    const response = request.existingResponse();
    if (response !== null) request.responseEnd = Math.round((e.timestamp - request.timestamp) * 1000);
    // Failed before a response: no extra info is coming (Playwright does the same).
    else request.setRawHeaders(null);
    this.#requests.delete(e.requestId);
    request.resolveResponse(null);
    request.finish();
    this.#page.requestFinished(e.requestId);
    if (request.favicon) return;
    // Chromium aborts a 204 and a 205, a script's request as well as a navigation. Nothing failed, so the request is one that finished.
    const noContent = noDocument(response);
    if (!noContent) request.setFailure(e.errorText || e.blockedReason || "");
    // No document comes of one either: its navigation is over like a failed one's, or a click that asked for it would wait
    // for a commit that never comes, and be made again.
    // A failed document request aborts its navigation; a cancelled one (superseded, or a mailto link Chrome hands off) only while it is still the frame's pending document, with Playwright's words, and only for waiters that know their loader.
    if (request.documentId !== undefined) {
      if (e.canceled !== true) this.#page.abortNavigation(request.frame().id, `${e.errorText} at ${request.url()}`, request.documentId);
      else if (request.frame().pendingDocumentId === request.documentId) this.#page.abortNavigation(request.frame().id, `${e.errorText}; maybe frame was detached?`, request.documentId, true);
    }
    this.#page.emit(noContent ? "requestfinished" : "requestfailed", request);
  }

  #patch(info: ExtraInfo, index: number): void {
    const response = info.seen[index];
    const requestExtra = info.requests[index];
    if (response !== undefined && requestExtra !== undefined) {
      response.request().setRawHeaders(requestExtra.headers);
      info.requests[index] = undefined;
    }
    const responseExtra = info.responses[index];
    if (response !== undefined && responseExtra !== undefined) {
      response.headersSize = responseExtra.headersText?.length ?? 0;
      response.setRawHeaders(responseExtra.headers);
      info.responses[index] = undefined;
    }
  }

  #checkFinished(requestId: string, info: ExtraInfo): void {
    if (!info.finished) return;
    if (info.seen.length <= info.responses.length && info.seen.length <= info.requests.length) {
      this.#extra.delete(requestId);
      return;
    }
    // ponytail: extra info that has not come EXTRA_INFO_GRACE ms after the load ended is not coming (Chrome's flag lies for some cached and service-worker responses); the provisional headers stand in.
    setTimeout(() => {
      if (this.#extra.get(requestId) !== info) return;
      for (const response of info.seen) {
        response.setRawHeaders(null);
        response.request().setRawHeaders(null);
      }
      this.#extra.delete(requestId);
    }, EXTRA_INFO_GRACE).unref();
  }
}

/** Playwright's rendering of a console argument: strings bare, objects and arrays from their preview, the rest by description. */
export function preview(remote: Protocol.Runtime.RemoteObject): string {
  if (remote.type === "undefined") return "undefined";
  if ("value" in remote) return String(remote.value);
  if (remote.unserializableValue !== undefined) return String(remote.unserializableValue);
  if (remote.description === "Object" && remote.preview !== undefined) return `{${remote.preview.properties.map((p) => `${p.name}: ${p.value}`).join(", ")}}`;
  if (remote.subtype === "array" && remote.preview !== undefined) {
    const entries = remote.preview.properties.map((p) => ({ index: Number(p.name), value: p.value })).filter((p) => Number.isInteger(p.index) && p.index >= 0).toSorted((a, b) => a.index - b.index);
    const tokens: string[] = [];
    let last = -1;
    for (const { index, value } of entries) {
      const empty = index - last - 1;
      if (empty === 1) tokens.push("empty");
      else if (empty > 1) tokens.push(`empty x ${empty}`);
      tokens.push(String(value));
      last = index;
    }
    return `[${tokens.join(", ")}]`;
  }
  return remote.description ?? "";
}
