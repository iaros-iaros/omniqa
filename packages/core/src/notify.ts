/**
 * Post `{ text }` to a Slack-style incoming webhook (Slack, Mattermost, Rocket.Chat and Google Chat take that body) and
 * resolve to undefined, or to one line saying why it was not delivered. Never throws: a channel that is down must not
 * fail the sync that reports to it.
 */
export const postText = (url: string, text: string, fetchImpl: typeof fetch = globalThis.fetch, timeoutMs = 5000): Promise<string | undefined> => postMessage(url, { text }, fetchImpl, timeoutMs);

/** Post a message as it is given, `{ text }` or Slack's `{ text, blocks }`, as postText posts its text. */
export async function postMessage(url: string, message: Record<string, unknown>, fetchImpl: typeof fetch = globalThis.fetch, timeoutMs = 5000): Promise<string | undefined> {
  try {
    const response = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(message), signal: AbortSignal.timeout(timeoutMs) });
    return response.ok ? undefined : `the webhook answered HTTP ${response.status}`;
  } catch (err) {
    // A fetch that failed has its reason on itself or on its cause (DNS, refused connection, TLS); the timeout's DOMException has none.
    const e = (err as { cause?: unknown } | undefined)?.cause ?? err;
    return `the webhook was not reached: ${String((e as { message?: unknown })?.message ?? e).split("\n")[0]}`;
  }
}
