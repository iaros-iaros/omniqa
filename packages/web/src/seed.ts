import type { ContextLike, ContextOptions } from "./driver.ts";
import type { SeedCookie, SeedItem } from "@omniqa/core";

/** What an environment asks of every browser context opened for it: product.yaml `cookies` and `localStorage`, seeded once it is open, and `httpAuth` and `ownCertificate`, which it is opened with. */
export interface ContextSeed {
  cookies: SeedCookie[];
  localStorage: SeedItem[];
  httpAuth?: { username: string; password: string };
  ownCertificate?: true;
}

/**
 * The options a browser context of an environment is opened with: the answer to its HTTP sign-in, given to the environment's
 * own origin alone, and its own certificate taken. None for an environment that says neither, so nothing changes for it.
 */
export function contextOptionsFor(seed: Pick<ContextSeed, "httpAuth" | "ownCertificate"> | undefined, baseUrl: string): Pick<ContextOptions, "httpCredentials" | "ignoreHTTPSErrors"> {
  return {
    ...(seed?.httpAuth === undefined ? {} : { httpCredentials: { ...seed.httpAuth, origin: new URL(baseUrl).origin } }),
    ...(seed?.ownCertificate === true ? { ignoreHTTPSErrors: true } : {}),
  };
}

/**
 * Set the environment's cookies and localStorage items on a context before its first navigation: a switch of the product, or
 * what turns off a modal that only shows now and then, so no test, authoring session or crawl meets it. A notice every visitor
 * answers is not seeded: a test answers it in a step.
 */
export async function seedContext(context: ContextLike, seed: ContextSeed, baseUrl: string): Promise<void> {
  const base = new URL(baseUrl);
  if (seed.cookies.length > 0) await context.addCookies(seed.cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain ?? base.hostname, path: c.path ?? "/" })));
  if (seed.localStorage.length > 0) {
    // ponytail: an init script per page load; storageState on the context would need the context to be created here.
    await context.addInitScript(({ origin, items }: { origin: string; items: [string, string][] }) => {
      if (location.origin !== origin) return;
      for (const [key, value] of items) localStorage.setItem(key, value);
    }, { origin: base.origin, items: seed.localStorage.map((i): [string, string] => [i.key, i.value]) });
  }
}
