export interface FetchCall {
  url: string;
  method: string;
  /** Lower-cased header names. */
  headers: Record<string, string>;
  body?: string;
}

export const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
export const text = (body: string, status = 200): Response => new Response(body, { status });

/** A fetch that records every call and answers from `routes`, keyed by `METHOD url`; anything else is a 404 "no route". */
export function stubFetch(routes: Record<string, (call: FetchCall) => Response>): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: FetchCall = { url: String(input), method: init?.method ?? "GET", headers: Object.fromEntries(new Headers(init?.headers).entries()) };
    if (typeof init?.body === "string") call.body = init.body;
    calls.push(call);
    const route = routes[`${call.method} ${call.url}`];
    return route === undefined ? text("no route", 404) : route(call);
  }) as typeof fetch;
  return { fetchImpl, calls };
}
