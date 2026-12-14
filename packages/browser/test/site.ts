import { createServer, type Server } from "node:http";

export interface Site {
  url: string;
  /** An origin nothing listens on (a port that was open and closed): `net::ERR_CONNECTION_REFUSED`, where port 1 would be `ERR_UNSAFE_PORT`. */
  deadUrl: string;
  /** Every path requested, in order. */
  requests: string[];
  /** The cookie header of the last request, if any. */
  lastCookie: string | undefined;
  close(): void;
}

const html = (title: string, body: string) => `<!doctype html><title>${title}</title>${body}`;

/** A small site on localhost for the driver tests: pages, a redirect chain, a login that sets a cookie, slow and failing resources, frames, dialogs. */
export async function startSite(): Promise<Site> {
  const requests: string[] = [];
  const open: { end(): void }[] = [];
  const site: Site = { url: "", deadUrl: "", requests, lastCookie: undefined, close: () => undefined };
  const dead = createServer();
  await new Promise<void>((resolve) => dead.listen(0, "127.0.0.1", resolve));
  site.deadUrl = `http://127.0.0.1:${(dead.address() as { port: number }).port}`;
  await new Promise<void>((resolve) => dead.close(() => resolve()));
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname;
    requests.push(path);
    site.lastCookie = req.headers.cookie;
    const send = (status: number, body: string, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers });
      res.end(body);
    };
    switch (path) {
      case "/":
        return send(200, html("Home", '<h1>Home</h1><a id="l" href="/second">Second</a><div id="d" style="margin:40px;width:100px;height:50px">box</div>'));
      case "/second":
        return send(200, html("Second", "<p>second</p>"));
      // What a product answers a form it took, or a link that only counts a click: no document, and nothing wrong.
      case "/nocontent":
        res.writeHead(204);
        return res.end();
      // 205 Reset Content: as a 204, an answer no document comes of.
      case "/resetcontent":
        res.writeHead(205);
        return res.end();
      case "/saves":
        return send(200, html("Saves", '<form method="post" action="/nocontent"><input name="n" value="1"><button id="save">Save</button></form><a id="quiet" href="/nocontent">Quiet</a> <a id="reset" href="/resetcontent">Reset</a>'));
      case "/datalinks":
        // Links to data: addresses: a page, which no browser opens from a link, and an image, which Firefox does.
        return send(200, html("Data links", '<a id="html" href="data:text/html,<p>data</p>">Page</a> <a id="img" href="data:image/gif;base64,R0lGODlhAQABAAAAACw=">Image</a>'));
      // A page that sends its visitor on by script, n times, then stays: what a sign-in or a router does while a test looks for an element.
      case "/bounce": {
        const n = Number(url.searchParams.get("n") ?? 0);
        return send(200, n > 0 ? html(`Bounce ${n}`, `<p>on the way</p><script>setTimeout(() => location.replace("/bounce?n=${n - 1}"), 10)</script>`) : html("Landed", '<p id="end">here</p><p class="row">a</p><p class="row">b</p>'));
      }
      case "/redirect":
        return send(302, "", { location: "/redirect2" });
      case "/redirect2":
        return send(302, "", { location: "/second" });
      case "/login":
        if (req.method === "POST") return send(302, "", { location: "/", "set-cookie": "s=1; Path=/" });
        return send(200, html("Login", '<form method="post" action="/login"><label>User <input name="u"></label><label>Password <input type="password" name="p"></label><button>Log in</button></form>'));
      case "/download":
        return send(200, "hi", { "content-type": "text/plain", "content-disposition": 'attachment; filename="x.txt"' });
      case "/slow": {
        const t = setTimeout(() => send(200, "slow", { "content-type": "text/plain" }), Number(url.searchParams.get("ms") ?? 700));
        open.push({ end: () => clearTimeout(t) });
        return;
      }
      case "/never":
        open.push(res);
        return;
      case "/fetching":
        return send(200, html("Fetching", '<script>window.n = 0; window.go = () => fetch("/slow").then(() => { window.n++; document.title = "fetched " + window.n; }); go();</script>'));
      case "/blocked":
        return send(200, html("Blocked", '<img src="/never">'));
      case "/frames":
        return send(200, html("Frames", '<iframe id="f" src="/second"></iframe><iframe id="s" srcdoc="<p>in</p>"></iframe><div id="not"></div>'));
      case "/dialog":
        return send(200, html("Dialog", '<script>alert("hi"); confirm("?"); document.title = "after"</script>'));
      case "/beforeunload":
        return send(200, html("Leaving", '<button id="b">stay</button><script>addEventListener("beforeunload", (e) => { e.preventDefault(); e.returnValue = "x"; });</script>'));
      case "/assets":
        return send(200, html("Assets", '<script src="/app.js"></script><script src="/missing.js"></script><script>fetch("/api/items").then((r) => r.json()).then((j) => { document.title = "items " + j.length; }); fetch("' + site.deadUrl + '/down").catch(() => {}); console.error("boom", { a: 1 }, [1, 2]); console.warn("careful"); setTimeout(() => { throw new Error("late") }, 0);</script>'));
      case "/app.js":
        return send(200, "window.app = 1;", { "content-type": "application/javascript" });
      case "/api/items":
        return send(200, '[{"id":1},{"id":2}]', { "content-type": "application/json" });
      case "/tall":
        return send(200, html("Tall", '<div style="height:3000px;background:linear-gradient(red, blue)"></div><p id="end">end</p>'));
      case "/form":
        return send(200, html("Form", '<form onsubmit="event.preventDefault(); document.title = \'submitted \' + this.q.value"><input name="q" id="q"></form><p id="out"></p>'));
      case "/font":
        return send(200, html("Font", '<style>@font-face { font-family: slow; src: url(/never) format("woff2"); }</style><p style="font-family: slow">Hi</p>'));
      case "/storage":
        return send(200, html("Storage", `<p id="c">cookie: ${req.headers.cookie ?? "none"}</p><p id="ls"></p><p id="init"></p><script>document.getElementById("ls").textContent = "storage: " + (localStorage.getItem("news") ?? "none"); document.getElementById("init").textContent = "init: " + (window.__init ?? "none"); localStorage.setItem("seen", "yes")</script>`));
      case "/width":
        return send(200, html("Width", '<meta name="viewport" content="width=device-width"><p id="w"></p><script>document.getElementById("w").textContent = innerWidth + " " + navigator.maxTouchPoints + " " + devicePixelRatio</script>'));
      case "/hints":
        return send(200, html("Hints", `<p id="h">${["sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform"].map((h) => `${h}: ${req.headers[h] ?? "none"}`).join(" | ")}</p>`));
      case "/popup":
        return send(200, html("Popup", '<button id="open" onclick="window.open(\'/second\')">open</button>'));
      case "/overlay": {
        const gone = Number(url.searchParams.get("gone") ?? 0);
        return send(200, html("Overlay", `<button id="b" onclick="document.title = 'clicked'" style="width:400px;height:40px">Open</button><div id="banner" style="position:fixed;left:0;top:0;width:300px;height:100px;background:#333;color:#fff"><p>We use cookies</p><button id="ok">OK</button></div>${gone > 0 ? `<script>setTimeout(() => document.getElementById('banner').remove(), ${gone})</script>` : ""}`));
      }
      case "/moving":
        return send(200, html("Moving", `<style>#m { position: relative; left: 0; transition: left ${Number(url.searchParams.get("ms") ?? 400)}ms linear; }</style><button id="m" onclick="document.title = 'clicked at ' + Math.round(this.getBoundingClientRect().left)">Move</button><script>document.getElementById('m').offsetWidth; document.getElementById('m').style.left = '300px';</script>`));
      case "/sticky":
        return send(200, html("Sticky", `<div id="head" style="position:fixed;top:0;left:0;right:0;height:120px;background:#eee">Header</div><div style="height:1000px"></div><button id="t" onclick="document.title = 'tapped'">Tap</button><div style="height:2000px"></div><script>scrollTo(0, 960)</script>`));
      case "/navclick":
        return send(200, html("Nav", '<a id="go" href="/second">Go</a>'));
      case "/inner":
        // A document that is one button: what a click on the frame that shows it lands on.
        return send(200, html("Inner", '<body style="margin:0"><button style="width:100vw;height:100vh" onclick="parent.postMessage(\'clicked\', \'*\')">Inner</button>'));
      case "/sw.js":
        // A service worker that does nothing: what matters is that it starts.
        return send(200, "", { "content-type": "application/javascript" });
      case "/nest":
        // A frame around the document `src` names: on another host than its own page, a frame of another site in a frame of another site.
        return send(200, html("Nest", `<iframe id="in" src="${url.searchParams.get("src") ?? "/form"}" style="margin:30px;border:3px solid black;width:300px;height:120px"></iframe>`));
      case "/embeds":
        return send(200, html("Embeds", '<iframe id="f" src="/inner" style="width:300px;height:150px;border:0"></iframe><div id="card" role="button" style="width:300px;height:150px"><iframe src="/inner" style="width:300px;height:150px;border:0"></iframe></div><audio id="tone" controls src="/tone.wav" style="display:block;width:400px"></audio><script>window.clicks = 0; addEventListener("message", () => window.clicks++); window.media = 0; for (const type of ["play", "pause", "seeking"]) document.getElementById("tone").addEventListener(type, () => window.media++);</script>'));
      case "/stopper":
        // A page that takes every click at the window, before anything else hears of it.
        return send(200, html("Stopper", '<button id="b">B</button><script>window.handled = 0; for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) addEventListener(type, (event) => { event.stopImmediatePropagation(); if (type === "click") window.handled++; }, true);</script>'));
      case "/tone.wav": {
        // Half a second of silence: a media element with something to play.
        const samples = 4000;
        const wav = Buffer.alloc(44 + samples);
        wav.write("RIFF", 0);
        wav.writeUInt32LE(36 + samples, 4);
        wav.write("WAVEfmt ", 8);
        wav.writeUInt32LE(16, 16);
        wav.writeUInt16LE(1, 20);
        wav.writeUInt16LE(1, 22);
        wav.writeUInt32LE(8000, 24);
        wav.writeUInt32LE(8000, 28);
        wav.writeUInt16LE(1, 32);
        wav.writeUInt16LE(8, 34);
        wav.write("data", 36);
        wav.writeUInt32LE(samples, 40);
        wav.fill(128, 44);
        res.writeHead(200, { "content-type": "audio/wav", "content-length": String(wav.length) });
        return void res.end(wav);
      }
      case "/external2":
        // Links to another application the driver's listener used to miss: one a locator never touched, one in SVG by xlink:href, one whose click the page stops at its window.
        return send(200, html("External 2", '<a id="t" href="tel:+123456">Call</a> <svg width="120" height="30" xmlns:xlink="http://www.w3.org/1999/xlink"><a id="s" xlink:href="tel:+123456"><text y="20">In SVG</text></a></svg> <a id="stop" href="tel:+123456">Stopped</a> <button id="b" onclick="document.title = \'clicked\'">B</button><script>addEventListener("click", (event) => { if (event.target.id === "stop") event.stopImmediatePropagation(); }, true);</script>'));
      case "/telframe":
        return send(200, html("Tel frame", '<iframe id="f" src="/telonly" style="width:300px;height:100px;border:0"></iframe><button id="b" onclick="document.title = \'clicked\'">B</button>'));
      case "/telonly":
        return send(200, html("Tel only", '<body style="margin:0"><a href="tel:+123456" style="display:block;width:100vw;height:100vh">Call</a>'));
      case "/external":
        // A link, and a script, that send the tab to another application; a button and a field that show whether input still arrives.
        return send(200, html("External", '<a id="t" href="tel:+123456" onclick="this.dataset.clicks = String(Number(this.dataset.clicks ?? 0) + 1)">Call</a> <button id="b" onclick="document.title = \'clicked\'">B</button> <input id="i">'));
      case "/guarded":
        // Behind HTTP authentication: preview and s3cret are let in, anybody else is asked.
        if (req.headers.authorization === `Basic ${Buffer.from("preview:s3cret").toString("base64")}`) return send(200, html("Inside", "<p>Welcome.</p>"));
        return send(401, html("Guarded", "<p>Sign in.</p>"), { "www-authenticate": 'Basic realm="staging"' });
      case "/guardedpage":
        // A page anyone may open, whose script and whose image ask for what sits behind the sign-in.
        return send(200, html("Guarded page", '<button id="b" onclick="document.title = \'clicked\'">B</button><p id="s"></p><img src="/guarded?image" alt=""><script>fetch("/guarded").then((r) => { document.getElementById("s").textContent = "fetch " + r.status; });</script>'));
      case "/mailto":
        return send(200, html("Mail", '<a id="m" href="mailto:someone@example.test">Mail</a>'));
      case "/slowhit":
        return send(200, html("Slow hit", '<button id="b" onclick="document.title = \'clicked\'">B</button><script>const orig = document.elementsFromPoint.bind(document); document.elementsFromPoint = (x, y) => { const t = performance.now(); while (performance.now() - t < 150) { /* a slow hit test */ } return orig(x, y); };</script>'));
      default:
        return send(404, html("404", "<p>Not here</p>"));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // A file whose browser did not start never reaches its close(): the listening server alone must not keep its process, and
  // the runner that waits for it, for good (2026-11-18: firefox.test.ts stayed ten minutes with only its site open).
  server.unref();
  site.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  site.close = () => {
    for (const o of open) o.end();
    server.closeAllConnections();
    server.close();
  };
  return site;
}
