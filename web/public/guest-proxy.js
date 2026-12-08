// Page side of the guest proxy (sw.js): registers the service worker and answers
// its requests with vm.fetch(), so an iframe can show a web server of the guest.
//
//   const proxy = await startGuestProxy(vm);
//   iframe.src = proxy.url(15000, "/ui/");   // <site>/guest/<page id>/15000/ui/

const SCOPE = new URL("./", import.meta.url);
// This page's id in the mount (guest/<id>/<port>/...): the worker sends the requests of
// those URLs only to this page, so pages that each run a VM never answer for each other.
const PAGE_ID = `vm-${crypto.getRandomValues(new Uint32Array(2)).reduce((s, n) => s + n.toString(36), "")}`;
let vm = null;
let started = null;

/** Register sw.js, wait until it is active, serve its requests from `vm`. Safe to call again (the latest vm wins). */
export function startGuestProxy(theVm) {
  vm = theVm;
  started ??= start().catch((e) => { started = null; throw e; });
  return started;
}

async function start() {
  if (!("serviceWorker" in navigator)) throw new Error("this browser has no service workers: cannot show guest web pages");
  const sw = navigator.serviceWorker;
  sw.addEventListener("message", onMessage);
  sw.startMessages();
  const reg = await sw.register(new URL("./sw.js", import.meta.url), { scope: SCOPE.href });
  for (;;) {
    if (reg.active?.state === "activated") break;
    const w = reg.installing || reg.waiting || reg.active;
    await new Promise((r) => w.addEventListener("statechange", r, { once: true }));
  }
  // The iframe only needs an active worker; a fetch() from this page also needs it to control
  // the page. clients.claim() at activation usually did that; otherwise ask, briefly.
  if (!sw.controller) {
    reg.active.postMessage("guest-proxy:claim");
    await new Promise((r) => { sw.addEventListener("controllerchange", r, { once: true }); setTimeout(r, 3000); });
  }
  return {
    id: PAGE_ID,
    url: (port, path = "/") => new URL(`guest/${PAGE_ID}/${port}/${String(path).replace(/^\//, "")}`, SCOPE).href,
  };
}

function onMessage(e) {
  if (e.data?.type !== "guest-proxy:hello" || !e.ports[0]) return;
  const port = e.ports[0];
  if (!vm || (e.data.page && e.data.page !== PAGE_ID)) { port.postMessage({ type: "decline" }); port.close(); return; }
  port.onmessage = (m) => serve(port, m.data);
  port.postMessage({ type: "ready" });
}

// One request per port: "request" -> head, then one "chunk" per "pull", then "end" (or "error").
const live = new WeakMap(); // port -> { abort, reader }
async function serve(port, msg) {
  const st = live.get(port);
  if (msg.type === "cancel") {
    st?.abort.abort();
    st?.reader?.cancel().catch(() => {});
    port.close();
    return;
  }
  if (msg.type === "pull") {
    try {
      const r = st?.reader ? await st.reader.read() : { done: true };
      if (r.done) { port.postMessage({ type: "end" }); port.close(); return; }
      const buf = r.value.slice().buffer; // a copy: the SDK's buffer is not ours to detach
      port.postMessage({ type: "chunk", data: buf }, [buf]);
    } catch (err) {
      port.postMessage({ type: "error", message: String(err?.message ?? err) });
      port.close();
    }
    return;
  }
  if (msg.type !== "request") return;
  const abort = new AbortController();
  const state = { abort, reader: null };
  live.set(port, state);
  try {
    const res = await vm.fetch(`http://localhost:${msg.port}${msg.path}`, {
      method: msg.method,
      headers: msg.headers,
      body: msg.body,
      signal: abort.signal,
    });
    state.reader = res.body?.getReader() ?? null;
    port.postMessage({ type: "head", status: res.status, statusText: res.statusText, headers: [...res.headers] });
  } catch (err) {
    const why = err?.code === "ECONNREFUSED" ? "nothing listens there" : String(err?.message ?? err);
    port.postMessage({ type: "error", message: why });
    port.close();
  }
}
