// Service worker: serves <scope>guest/<page>/<port>/<path> from a TCP server on
// the guest's loopback. <page> is the id of the page that runs the VM (each page
// boots its own); guest/<port>/<path> without one goes to any page that runs a VM.
// It holds no state: for every request it asks the pages (guest-proxy.js) over a
// MessageChannel, the one with that id answers, calls vm.fetch() and streams the
// answer back one chunk per pull.
// A document under the mount that calls another port of this host or of localhost
// (another origin; the admin UI reaches the gateway's own listeners that way, as
// http://<host>:4000) is served from the same page's guest port too.
// Every other request is left alone (no respondWith), so it goes to the network.

const SCOPE = self.registration.scope;
const MOUNT = new URL("guest/", SCOPE);
const ANSWER_MS = 5000; // how long a page has to say it owns a VM (its thread may be busy with the kernel)
const DROP_REQUEST = new Set(["accept-encoding", "host", "connection", "keep-alive", "te", "upgrade", "proxy-connection", "transfer-encoding"]);
const DROP_RESPONSE = new Set(["connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "proxy-authenticate", "proxy-connection", "content-length", "content-encoding"]);
const NULL_BODY = new Set([101, 103, 204, 205, 304]);

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
// A page that loaded without a controller (first visit racing activation, shift-reload) asks to be claimed.
self.addEventListener("message", (e) => { if (e.data === "guest-proxy:claim") e.waitUntil(self.clients.claim()); });

/** { page, port, path } when the URL is under the mount (or the request comes from a document under it), else null. */
function target(req) {
  const u = new URL(req.url);
  if (u.origin !== MOUNT.origin) return null;
  const m = mountMatch(u);
  if (m) return { page: m.page, port: m.port, path: m.rest + u.search };
  // A same-origin URL outside the mount (an absolute path that escaped it) requested by a
  // document under the mount: the same guest port. The referrer is the only synchronous hint
  // (clients.get(clientId) would come too late for respondWith); the page's own requests never
  // carry a referrer under the mount, so they still go to the network. A top-level navigation
  // started from the frame is left alone too.
  if (req.destination === "document") return null;
  const from = req.referrer && req.referrer !== "about:client" ? mountMatch(new URL(req.referrer)) : null;
  if (from) return { page: from.page, port: from.port, path: u.pathname + u.search };
  return null;
}
function mountMatch(u) {
  if (u.origin !== MOUNT.origin || !u.pathname.startsWith(MOUNT.pathname)) return null;
  const m = /^(?:(vm-[a-z0-9]+)\/)?(\d{1,5})(\/.*)?$/.exec(u.pathname.slice(MOUNT.pathname.length));
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 65535) return null;
  return { page: m[1] ?? null, port: Number(m[2]), rest: m[3] || "/" };
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
/**
 * A request to another port of this site's host, or of a loopback name, that is not a
 * navigation. The admin UI builds its listeners' URLs from the page's hostname
 * (http://<host>:4000), so on a hosted site they name that host, not localhost. On an https
 * site the browser would block them as mixed content before this worker sees them: proxy()
 * gives the admin UI's document "upgrade-insecure-requests", and they arrive here as https.
 */
function loopback(req) {
  const u = new URL(req.url);
  if (u.origin === MOUNT.origin || !u.port || (u.protocol !== "http:" && u.protocol !== "https:") || req.mode === "navigate") return null;
  if (!LOOPBACK.has(u.hostname) && u.hostname !== self.location.hostname) return null;
  return { port: Number(u.port), path: u.pathname + u.search };
}
/** Served by the guest when the calling document is under the mount, else sent to the network as is. */
async function loopbackOrNetwork(event, l) {
  const client = event.clientId ? await self.clients.get(event.clientId) : null;
  const from = client ? mountMatch(new URL(client.url)) : null;
  if (!from) return fetch(event.request);
  // The guest server gets the Origin header the browser would have sent, so its CORS policy
  // answers as it would on a network: the browser applies Access-Control-Expose-Headers to
  // the response of a cross-origin call (the MCP client has to read Mcp-Session-Id).
  return proxy(event, from.page, l.port, l.path, self.location.origin);
}

self.addEventListener("fetch", (event) => {
  const t = target(event.request);
  if (t) return event.respondWith(proxy(event, t.page, t.port, t.path));
  const l = loopback(event.request);
  if (l && event.clientId) event.respondWith(loopbackOrNetwork(event, l));
});

const text = (status, msg) => new Response(msg + "\n", { status, headers: { "content-type": "text/plain; charset=utf-8" } });

/** Messages of a port as a queue: recv() resolves with the next one (or null after ms). */
function inbox(port) {
  const queue = [];
  let wake = null;
  port.onmessage = (e) => { if (wake) { wake(e.data); wake = null; } else queue.push(e.data); };
  return (ms) => queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve) => {
    wake = resolve;
    if (ms) setTimeout(() => { if (wake === resolve) { wake = null; resolve(null); } }, ms);
  });
}

/**
 * Ask every top-level page of this site that is not itself under the mount; the first that
 * answers wins. With an id, only the page of that id answers (the others decline at once).
 */
async function findPage(id) {
  const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const pages = all.filter((c) => c.frameType === "top-level" && c.url.startsWith(SCOPE) && !c.url.startsWith(MOUNT.href));
  const asks = pages.map((c) => {
    const ch = new MessageChannel();
    const recv = inbox(ch.port1);
    c.postMessage({ type: "guest-proxy:hello", page: id }, [ch.port2]);
    return recv(ANSWER_MS).then((m) => {
      if (m?.type === "ready") return { port: ch.port1, recv };
      ch.port1.close();
      throw new Error("no answer");
    });
  });
  const won = await Promise.any(asks).catch(() => null);
  if (won) for (const a of asks) a.then((x) => { if (x !== won) { x.port.postMessage({ type: "cancel" }); x.port.close(); } }, () => {});
  return won;
}

async function proxy(event, pageId, guestPort, guestPath, origin = null) {
  const req = event.request;
  const page = await findPage(pageId);
  if (!page) return text(503, pageId
    ? "The page that ran this guest VM is gone: reload the playground page."
    : "No page is running the guest VM: open the playground page, then reload this one.");
  const prefix = `${MOUNT.pathname}${pageId ? `${pageId}/` : ""}${guestPort}`;
  const headers = [];
  for (const [k, v] of req.headers) if (!DROP_REQUEST.has(k)) headers.push([k, v]);
  if (origin) headers.push(["origin", origin]);
  const body = req.method === "GET" || req.method === "HEAD" ? null : await req.arrayBuffer();
  page.port.postMessage({ type: "request", port: guestPort, path: guestPath, method: req.method, headers, body }, body ? [body] : []);
  const head = await page.recv();
  if (head.type === "error") { page.port.close(); return text(502, `Guest port ${guestPort}: ${head.message}`); }

  const out = new Headers();
  for (const [k, v] of head.headers) if (!DROP_RESPONSE.has(k.toLowerCase())) out.append(k, v);
  const loc = out.get("location");
  if (loc && loc.startsWith("/") && !loc.startsWith("//")) out.set("location", `${prefix}${loc}`);

  let done;
  event.waitUntil(new Promise((r) => { done = r; })); // keep the worker up while the body streams
  const finish = () => { page.port.close(); done(); };
  const stream = new ReadableStream({
    async pull(ctl) {
      page.port.postMessage({ type: "pull" });
      const m = await page.recv();
      if (m.type === "chunk") return ctl.enqueue(new Uint8Array(m.data));
      finish();
      if (m.type === "end") ctl.close();
      else ctl.error(new Error(m.message));
    },
    cancel() { page.port.postMessage({ type: "cancel" }); finish(); },
  }, { highWaterMark: 0 });

  const init = { status: head.status, statusText: head.statusText, headers: out };
  if (NULL_BODY.has(head.status) || req.method === "HEAD") { stream.cancel(); return new Response(null, init); }
  const html = /^text\/html/i.test(out.get("content-type") || "");
  if (!html) return new Response(stream, init);
  // On an https site: the document's own http:// calls are upgraded, not blocked (see loopback()).
  if (self.location.protocol === "https:") out.append("content-security-policy", "upgrade-insecure-requests");
  // The one rewrite: <base href="/x/"> -> <base href="<mount>/<page>/<port>/x/">, so the app's
  // relative assets, router base and API prefix (all derived from document.baseURI) stay in the mount.
  const doc = await new Response(stream).text();
  const fixed = doc.replace(/(<base\s[^>]*?href\s*=\s*["'])\/(?!\/)/i, `$1${prefix}/`);
  return new Response(fixed, init);
}
