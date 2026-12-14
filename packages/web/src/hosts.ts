import suffixes from "./vendor/publicSuffixList.json" with { type: "json" };

const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Hosting domains whose every name is another owner's, kept whole: an app's host under one of them is that one host, also where the public suffix list names only some of the services under it (amazonaws.com). */
const SHARED_SUFFIXES = ["vercel.app", "netlify.app", "herokuapp.com", "github.io", "pages.dev", "workers.dev", "web.app", "firebaseapp.com", "appspot.com", "azurewebsites.net", "onrender.com", "fly.dev", "railway.app", "amazonaws.com", "cloudfront.net"];

/** The public suffix list (publicsuffix.org, vendored by scripts/vendor-psl.mjs): the names under which different owners register, a country's second levels and the domains hosting companies hand out alike. */
const PUBLIC_SUFFIXES = new Set(suffixes.rules);

/**
 * How many of a host's last labels are its public suffix, by the list's own rules: the longest rule that matches wins, a
 * rule under a wildcard takes one label more (`*.ck`), an exception to one is a site itself (`!www.ck`), and a name no rule
 * knows (a company's own network, `shop.example`) has its last label as its suffix.
 */
function suffixLabels(labels: string[]): number {
  for (let i = 0; i < labels.length; i++) {
    const name = labels.slice(i).join(".");
    if (PUBLIC_SUFFIXES.has(`!${name}`)) return labels.length - i - 1;
    if (PUBLIC_SUFFIXES.has(name) || (i + 1 < labels.length && PUBLIC_SUFFIXES.has(`*.${labels.slice(i + 1).join(".")}`))) return labels.length - i;
  }
  return 1;
}

/**
 * The product's own hosts, as a test's steps and the linked-hosts file match them (regexes on `host:port`): the url's host
 * and the hosts under its registrable domain, on any port; an address, `localhost` or a name that is a public suffix itself
 * is that host alone. Every page a test's step may open as the product's is on this list, so it errs on the narrow side:
 * where the registrable domain starts is the public suffix list's to say, since under a domain that many owners share
 * (`myshop.myshopify.com`, `myapp.or.jp`) the neighbours are other people's sites.
 * ponytail: the list as it was vendored; a suffix registered since is not known until scripts/vendor-psl.mjs is run again.
 */
export function hostPatterns(url: string): string[] {
  const host = new URL(url).hostname;
  const labels = host.split(".");
  const alone = [`^${escaped(host)}:\\d+$`];
  if (/^[\d.]+$/.test(host) || host.includes(":") || SHARED_SUFFIXES.some((suffix) => host.endsWith(`.${suffix}`))) return alone;
  const suffix = suffixLabels(labels);
  return labels.length <= suffix ? alone : [`(^|\\.)${escaped(labels.slice(-(suffix + 1)).join("."))}:\\d+$`];
}

/**
 * The hosts a product links to that its owner switched on (.omniqa/approved-hosts.yaml), as `hostPatterns` gives the product's own:
 * a host as it is named and no other under its domain, on any port; one named with its port (an address, localhost), on
 * that port alone.
 */
export const linkedPatterns = (hosts: string[]): string[] => hosts.map((host) => (/:\d+$/.test(host) ? `^${escaped(host)}$` : `^${escaped(host)}:\\d+$`));

/** An address or localhost: a host that is named with its port. */
const local = (name: string): boolean => /^[\d.]+$/.test(name) || name === "localhost" || name.includes(":");

/**
 * The hosts a product links to or asks that are not its own, as `.omniqa/approved-hosts.yaml` names them: a name without its port, an
 * address or localhost with it (another port there is another service). `requests` are the urls its pages asked, `outbound`
 * the host names its pages link to: a local one among those names no port, so it names no service and is left out.
 */
export function linkedHostsOf(baseUrl: string, requests: string[], outbound: string[]): string[] {
  const own = hostPatterns(baseUrl).map((pattern) => new RegExp(pattern));
  const hosts = new Set<string>();
  for (const request of requests) {
    const url = URL.parse(request);
    if (url === null || !/^https?:$/.test(url.protocol)) continue;
    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    if (!own.some((pattern) => pattern.test(`${url.hostname}:${port}`))) hosts.add(local(url.hostname) ? `${url.hostname}:${port}` : url.hostname);
  }
  for (const name of outbound.map((host) => host.trim().toLowerCase())) {
    if (/^[a-z0-9.-]+\.[a-z0-9-]+$/.test(name) && !local(name) && !own.some((pattern) => pattern.test(`${name}:443`))) hosts.add(name);
  }
  return [...hosts].toSorted();
}
