import type { FrameBase, NetworkLike, PageBase } from "../model.ts";
import { noDocument, Request, Response, type ResourceType } from "../network.ts";
import type { BidiConnection } from "./connection.ts";

// A port of Playwright 1.64.1's bidiNetworkManager.ts (packages/playwright-core/src/server/bidi, Apache-2.0, Copyright (c) Microsoft
// Corporation; see NOTICE): the redirect chain by request id and redirectCount, the resource type from the destination and the
// initiator, the body through the session's data collector. The objects are network.ts's, so the netmap reads both drivers alike.

interface Header {
  name: string;
  value: { type: "string" | "base64"; value: string };
}

interface Timings {
  timeOrigin: number;
  requestTime: number;
  responseEnd: number;
}

export interface RequestData {
  request: string;
  url: string;
  method: string;
  headers: Header[];
  cookies: { name: string; value: { type: "string" | "base64"; value: string } }[];
  headersSize: number;
  bodySize: number | null;
  timings: Timings;
  destination?: string;
  initiatorType?: string | null;
}

export interface ResponseData {
  url: string;
  protocol: string;
  status: number;
  statusText: string;
  fromCache: boolean;
  headers: Header[];
  mimeType: string;
  bytesReceived: number;
  headersSize: number | null;
  bodySize: number | null;
}

interface BaseParams {
  context: string | null;
  navigation: string | null;
  redirectCount: number;
  request: RequestData;
  /** Milliseconds since the epoch. */
  timestamp: number;
}

export interface BeforeRequestSent extends BaseParams {
  initiator?: { type: string };
}

export interface ResponseStarted extends BaseParams {
  response: ResponseData;
}

export interface FetchError extends BaseParams {
  errorText: string;
}

const bytes = (v: { type: string; value: string }): string => (v.type === "base64" ? Buffer.from(v.value, "base64").toString("latin1") : v.value);

/** The headers as a record, names lower-cased, repeats joined with a newline as Chrome's `Network.Headers` carry set-cookie. */
export function headersOf(headers: Header[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of headers) {
    const name = h.name.toLowerCase();
    out[name] = name in out ? `${out[name]}\n${bytes(h.value)}` : bytes(h.value);
  }
  return out;
}

/** Playwright's resourceTypeFromBidi: the fetch destination first, the initiator for the plain fetches. */
function resourceTypeOf(destination: string | undefined, initiatorType: string | null | undefined, eventInitiator: string | undefined): ResourceType {
  switch (destination) {
    case "audio":
    case "video":
      return "media";
    case "audioworklet":
    case "paintworklet":
    case "script":
    case "serviceworker":
    case "sharedworker":
    case "worker":
      return "script";
    case "document":
    case "frame":
    case "iframe":
      return "document";
    case "font":
      return "font";
    case "image":
      return "image";
    case "style":
      return "stylesheet";
    case "track":
      return "texttrack";
    case "":
    case undefined:
      switch (initiatorType) {
        case "fetch":
          return "fetch";
        case "font":
          return "font";
        case "xmlhttprequest":
          return "xhr";
        case null:
        case undefined:
          return eventInitiator === "script" ? "xhr" : "document";
        default:
          return "other";
      }
    default:
      return "other";
  }
}

/** network.* of one page: requests by id, redirect chains, bodies, the in-flight counter, the page's request and response events. The browser routes the events here by context. */
export class NetworkManager implements NetworkLike {
  readonly #page: PageBase;
  readonly #session: BidiConnection;
  readonly #requests = new Map<string, Request>();
  /** The document request of each navigation, by navigation id, the last of its redirect chain. */
  readonly #documents = new Map<string, Request>();
  /** The error text of a failed document request, by navigation id, for the navigationFailed event that may follow. */
  readonly failures = new Map<string, string>();
  /** The last hop of a redirect chain, finished at its 3xx and kept by request id to link the next hop as its redirectedFrom; a hop the browser never follows leaves at the next main document. */
  readonly #redirects = new Map<string, Request>();

  constructor(page: PageBase, session: BidiConnection) {
    this.#page = page;
    this.#session = session;
  }

  document(navigation: string): Request | undefined {
    return this.#documents.get(navigation);
  }

  prune(navigations: Set<string>): void {
    for (const id of this.#documents.keys()) if (!navigations.has(id)) this.#documents.delete(id);
    for (const id of this.failures.keys()) if (!navigations.has(id)) this.failures.delete(id);
    this.#redirects.clear();
  }

  /** A frame left (removed, or its page closed): its requests in flight settle with no response, as on DevTools. */
  abandonFrame(frameId: string): void {
    for (const [id, request] of this.#requests) {
      if (request.frame().id !== frameId) continue;
      this.#requests.delete(id);
      request.resolveResponse(null);
      request.finish();
      this.#page.requestFinished(id);
      this.#page.emit("requestfinished", request);
    }
  }

  onBeforeRequestSent(p: BeforeRequestSent, frame: FrameBase | undefined): void {
    if (p.request.url.startsWith("data:")) return;
    const id = p.request.request;
    let redirectedFrom: Request | null = null;
    if (p.redirectCount > 0) {
      const previous = this.#redirects.get(id) ?? this.#requests.get(id);
      this.#redirects.delete(id);
      if (previous !== undefined) {
        if (this.#requests.get(id) === previous) this.#finish(previous);
        redirectedFrom = previous;
      }
    }
    const owner = redirectedFrom?.frame() ?? frame;
    if (owner === undefined) return;
    const documentId = p.navigation ?? undefined;
    const t = p.request.timings;
    const headers = headersOf(p.request.headers);
    // BiDi carries the cookies beside the headers; the wire header is what allHeaders() promises.
    if (headers.cookie === undefined && p.request.cookies.length > 0) headers.cookie = p.request.cookies.map((c) => `${c.name}=${bytes(c.value)}`).join("; ");
    const request = new Request(owner, { id, url: p.request.url, method: p.request.method, headers, resourceType: resourceTypeOf(p.request.destination, p.request.initiatorType, p.initiator?.type), timestamp: (t.timeOrigin + t.requestTime) / 1000, wallTime: p.timestamp / 1000 }, redirectedFrom, documentId);
    // BiDi's headers are the ones on the wire: nothing more is coming.
    request.setRawHeaders(null);
    this.#requests.set(id, request);
    if (documentId !== undefined) {
      this.#documents.set(documentId, request);
      owner.pendingDocumentId = documentId;
    }
    if (request.favicon) return;
    if (request.resourceType() !== "eventsource") this.#page.requestStarted(id);
    this.#page.emit("request", request);
  }

  onResponseStarted(p: ResponseStarted): void {
    const request = this.#requests.get(p.request.request);
    if (request === undefined) return;
    const response = new Response(request, {
      status: p.response.status,
      statusText: p.response.statusText,
      headers: headersOf(p.response.headers),
      body: async () => {
        const { bytes: data } = await this.#session.send<{ bytes: { type: "string" | "base64"; value: string } }>("network.getData", { request: p.request.request, dataType: "response" });
        return Buffer.from(data.value, data.type === "base64" ? "base64" : "utf8");
      },
    });
    response.setRawHeaders(null);
    response.headersSize = p.response.headersSize ?? 0;
    request.resolveResponse(response);
    if (!request.favicon) this.#page.emit("response", response);
  }

  onResponseCompleted(p: ResponseStarted): void {
    const request = this.#requests.get(p.request.request);
    if (request === undefined) return;
    const response = request.existingResponse();
    if (response !== null) response.transferSize = p.response.bytesReceived || (p.response.headersSize ?? 0) + (p.response.bodySize ?? 0);
    request.responseEnd = Math.round(p.request.timings.responseEnd - p.request.timings.requestTime);
    this.#finish(request);
    // A redirect: the next hop arrives as the same request id with redirectCount + 1 and links to this one.
    if (response !== null && response.status() >= 300 && response.status() <= 399 && response.headers().location !== undefined) this.#redirects.set(request.id, request);
  }

  onFetchError(p: FetchError): void {
    const request = this.#requests.get(p.request.request);
    if (request === undefined) return;
    if (request.existingResponse() !== null) request.responseEnd = Math.round(p.request.timings.responseEnd - p.request.timings.requestTime);
    this.#requests.delete(request.id);
    request.resolveResponse(null);
    request.finish();
    this.#page.requestFinished(request.id);
    if (request.favicon) return;
    // Firefox ends a navigation answered 204 or 205 as an aborted request. Nothing failed: it finished, as on Chrome.
    const noContent = p.errorText === "NS_BINDING_ABORTED" && noDocument(request.existingResponse());
    if (!noContent) request.setFailure(p.errorText);
    // A failed document request aborts its navigation; a cancelled one (superseded, a download, a mailto link) only while it is still the frame's pending document, and only for waiters that know their navigation.
    if (request.documentId !== undefined) {
      this.failures.set(request.documentId, p.errorText);
      if (p.errorText !== "NS_BINDING_ABORTED") this.#page.abortNavigation(request.frame().id, `${p.errorText} at ${request.url()}`, request.documentId);
      else if (request.frame().pendingDocumentId === request.documentId) this.#page.abortNavigation(request.frame().id, `${p.errorText}; maybe frame was detached?`, request.documentId, true);
    }
    this.#page.emit(noContent ? "requestfinished" : "requestfailed", request);
  }

  #finish(request: Request): void {
    this.#requests.delete(request.id);
    request.resolveResponse(null);
    request.finish();
    this.#page.requestFinished(request.id);
    if (!request.favicon) this.#page.emit("requestfinished", request);
  }
}
