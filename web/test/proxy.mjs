#!/usr/bin/env node
// Test of the guest proxy (web/public/sw.js + guest-proxy.js) in the installed
// Google Chrome (headless, playwright-core): a minimal harness page (served by
// page.route, independent of index.html) boots the guest and shows
// agentgateway's admin UI (guest 127.0.0.1:15000) in an iframe.
//
//   BASE=/ungatewway/   serve under a path prefix
//   HEADED=1            show the browser
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const BASE = (() => {
  let b = process.env.BASE || "/";
  if (!b.startsWith("/")) b = "/" + b;
  return b.endsWith("/") ? b : b + "/";
})();
const T0 = Date.now();
const say = (...a) => console.log(`[proxy +${((Date.now() - T0) / 1000).toFixed(1)}s]`, ...a);

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
async function until(what, fn, timeoutMs, everyMs = 250) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}
const failures = [];
const check = (ok, msg) => { say(ok ? "PASS" : "FAIL", msg); if (!ok) failures.push(msg); };

// The harness: boot, start the services, start the proxy (twice: must be safe), show the UI.
const HARNESS = `<!doctype html><meta charset="utf-8"><title>guest proxy test</title>
<iframe id="ui" style="width:1280px;height:800px;border:0"></iframe>
<script type="module">
import { bootGuest, startServices, waitForGateway } from "./guest.js";
import { startGuestProxy } from "./guest-proxy.js";
const t = (window.__t = { controlledAtLoad: !!navigator.serviceWorker.controller, signals: [] });
performance.setResourceTimingBufferSize(100000);
try {
  const vm = (t.vm = await bootGuest({ log: () => {} }));
  await startServices(vm);
  await waitForGateway(vm);
  for (let i = 0; ; i++) {
    try { (await vm.connect(15000)).close(); break; } catch (e) { if (i > 240) throw e; await new Promise((r) => setTimeout(r, 250)); }
  }
  const p1 = await startGuestProxy(vm);
  const p2 = await startGuestProxy(vm);
  // A third call with a wrapper that records each request's AbortSignal (the latest vm wins).
  const p3 = await startGuestProxy({ fetch: (url, init) => { t.signals.push({ url, signal: init.signal }); return vm.fetch(url, init); } });
  t.sameProxy = p1 === p2 && p2 === p3;
  t.proxy = p1;
  t.controlled = !!navigator.serviceWorker.controller;
  t.uiUrl = p1.url(15000, "/ui/");
  document.getElementById("ui").src = t.uiUrl;
  t.ready = true;
} catch (e) {
  t.error = String(e && e.stack || e);
}
</script>`;

const port = await freePort();
const serverLog = [];
const server = spawn(process.execPath, [fileURLToPath(new URL("../serve.mjs", import.meta.url))], {
  env: { ...process.env, PORT: String(port), BASE, COI: "", QUIET: "" },
  stdio: ["ignore", "pipe", "inherit"],
});
let serverOut = "";
server.stdout.on("data", (b) => {
  serverOut += b;
  let i;
  while ((i = serverOut.indexOf("\n")) >= 0) { serverLog.push(serverOut.slice(0, i)); serverOut = serverOut.slice(i + 1); }
});
let browser;
let exitCode = 1;
try {
  await until("the server", () => serverLog.some((l) => l.startsWith("serving")), 10000, 50);
  const origin = `http://127.0.0.1:${port}`;
  const site = `${origin}${BASE}`;
  const harnessUrl = `${site}__proxy-test.html`;
  const mount = `${site}guest/`;
  say(`server pid ${server.pid} at ${site}`);

  browser = await chromium.launch({ channel: "chrome", headless: !process.env.HEADED });
  say(`chrome ${browser.version()}`);
  const context = await browser.newContext({ viewport: { width: 1300, height: 900 } });
  const page = await context.newPage();
  const consoleLines = [];
  const requests = []; // { url, frame, sw, status }
  page.on("console", (m) => consoleLines.push(`${m.type()}: ${m.text()}`));
  page.on("pageerror", (e) => consoleLines.push(`pageerror: ${e.message}`));
  page.on("response", (r) => {
    let frame = "";
    try { frame = r.request().frame().url(); } catch {}
    requests.push({ url: r.url(), frame, sw: r.fromServiceWorker(), status: r.status() });
  });
  let harnessServed = 0;
  await page.route(harnessUrl, (route) => { harnessServed++; return route.fulfill({ contentType: "text/html; charset=utf-8", body: HARNESS }); });

  const loadHarness = async (what) => {
    try {
      return await until(what, () => page.evaluate(() => {
        if (window.__t?.error) throw new Error(window.__t.error);
        return window.__t?.ready ? { controlledAtLoad: __t.controlledAtLoad, controlled: __t.controlled, sameProxy: __t.sameProxy, uiUrl: __t.uiUrl, pageId: __t.proxy.id } : null;
      }), 180000, 500);
    } catch (e) {
      say("console so far:\n  " + consoleLines.slice(-30).join("\n  "));
      say("server log tail:\n  " + serverLog.slice(-15).join("\n  "));
      throw e;
    }
  };
  // The harness page's own mount: guest/<page id>/15000/ (guest-proxy.js picks the id).
  const pageMount = (id) => `${mount}${id}/15000/`;
  const uiFrame = () => page.frames().find((f) => /^vm-[a-z0-9]+\/15000\//.test(f.url().slice(mount.length)) && f.url().startsWith(mount));

  // ---- first visit: no worker registered yet
  await page.goto(harnessUrl);
  const h1 = await loadHarness("guest, services and proxy");
  say("harness:", JSON.stringify(h1));
  check(/^vm-[a-z0-9]+$/.test(h1.pageId) && h1.uiUrl === `${pageMount(h1.pageId)}ui/`, `proxy.url(15000, "/ui/") = ${h1.uiUrl}`);
  check(h1.sameProxy, "startGuestProxy called three times resolves with the same proxy");
  check(h1.controlled, "after startGuestProxy the harness page is controlled by the worker");

  // 1. The UI renders, with data that only an API call can bring (the gateway's own config).
  const frameText = (f, re, what) => until(what, () => f.evaluate((src) => {
    const t = document.body?.innerText ?? "";
    return new RegExp(src).test(t) ? t : null;
  }, re.source).catch(() => null), 30000);
  const showsConfig = async (f, label) => {
    await f.click('a[href$="/mcp/servers"]');
    const mcp = await frameText(f, /calculator[\s\S]*guest|guest[\s\S]*calculator/, "MCP servers calculator and guest");
    check(true, `${label}: UI page MCP > Servers lists ${["calculator", "guest"].filter((n) => mcp.includes(n)).join(" and ")} (from the API)`);
    await f.click('a[href$="/llm/models"]');
    await frameText(f, /mock-gpt/, "LLM model mock-gpt");
    check(true, `${label}: UI page LLM > Models lists mock-gpt (from the API); frame at ${f.url()}`);
  };
  let frame = await until("the UI iframe", uiFrame, 15000);
  await frameText(frame, /Gateway Overview/, "the UI home");
  const baseURI = await frame.evaluate(() => document.baseURI);
  check(baseURI === `${pageMount(h1.pageId)}ui/`, `the frame's document.baseURI is ${baseURI} (rewritten <base href>)`);
  await showsConfig(frame, "first visit");

  // 4. A fetch from the harness page itself.
  const direct = await page.evaluate(async () => {
    const r = await fetch(__t.proxy.url(15000, "/config_dump"));
    const ctype = r.headers.get("content-type");
    const j = await r.json();
    return { status: r.status, ctype, keys: Object.keys(j) };
  }).catch((e) => ({ error: String(e) }));
  check(direct.status === 200 && /json/.test(direct.ctype) && direct.keys?.length > 0, `page fetch ${pageMount(h1.pageId)}config_dump: ${direct.status} ${direct.ctype}, JSON keys ${JSON.stringify(direct.keys ?? direct.error)}`);

  // The root redirect: guest answers 308 Location /ui/, the worker rewrites it into the mount.
  const redir = await page.evaluate(async () => {
    const r = await fetch(__t.proxy.url(15000, "/"), { redirect: "manual" });
    const f = await fetch(__t.proxy.url(15000, "/"));
    return { type: r.type, followed: f.url, status: f.status };
  });
  check(redir.followed === `${pageMount(h1.pageId)}ui/` && redir.status === 200, `GET ${pageMount(h1.pageId)} follows the guest's redirect to ${redir.followed} (${redir.status})`);

  // A port where nothing listens: 502 with a plain message.
  const nolisten = await page.evaluate(async () => { const r = await fetch(__t.proxy.url(1, "/")); return `${r.status} ${(await r.text()).trim()}`; });
  check(/^502 /.test(nolisten), `nothing on guest port 1: ${nolisten}`);

  // POST with a body, streamed back (agentgateway on guest port 4000 -> mockllm), then a cancelled stream.
  const streamed = await page.evaluate(async () => {
    const post = (content) => fetch(__t.proxy.url(4000, "/v1/chat/completions"), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({ model: "mock-gpt", stream: true, messages: [{ role: "user", content }] }),
    });
    const r = await post("proxy-stream-check");
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
    let text = "", reads = 0;
    for (;;) { const { value, done } = await reader.read(); if (done) break; reads++; text += value; }
    const said = text.split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content ?? "").join("");
    // Cancel a long stream after its first chunk: the page's vm.fetch must be aborted.
    const before = __t.signals.length;
    const r2 = await post("long ".repeat(400));
    const rd2 = r2.body.getReader();
    await rd2.read();
    await rd2.cancel();
    const sig = __t.signals.slice(before).find((s) => s.url.includes(":4000/"));
    const t0 = performance.now();
    while (sig && !sig.signal.aborted && performance.now() - t0 < 5000) await new Promise((res) => setTimeout(res, 50));
    return { status: r.status, ctype: r.headers.get("content-type"), reads, said, aborted: !!sig?.signal.aborted, abortMs: Math.round(performance.now() - t0) };
  }).catch((e) => ({ error: String(e) }));
  check(streamed.status === 200 && /event-stream/.test(streamed.ctype) && streamed.reads > 1 && /proxy-stream-check/.test(streamed.said),
    `POST through the mount streamed back in ${streamed.reads} reads: ${JSON.stringify(streamed.said ?? streamed.error)}`);
  check(streamed.aborted, `cancelling a proxied stream aborts the page's vm.fetch (after ${streamed.abortMs} ms)`);

  // An absolute root path from inside the frame (escapes the mount): routed by its referrer.
  const escaped = await frame.evaluate(async () => {
    const r = await fetch("/config_dump");
    return { status: r.status, ctype: r.headers.get("content-type") };
  }).catch((e) => ({ error: String(e) }));
  check(escaped.status === 200 && /json/.test(escaped.ctype), `frame fetch("/config_dump") (outside the mount) answered by the guest: ${JSON.stringify(escaped)}`);

  // Another loopback origin from inside the frame (the admin UI's playgrounds call
  // http://<host>:4000 and :4001): answered by the same guest, not the network.
  const loop = await frame.evaluate(async () => {
    const r = await fetch(`http://${location.hostname}:4000/v1/models`);
    return { status: r.status, ctype: r.headers.get("content-type"), body: (await r.text()).slice(0, 200) };
  }).catch((e) => ({ error: String(e) }));
  check(loop.status === 200 && /json/.test(loop.ctype) && /mock-gpt|"data"/.test(loop.body), `frame fetch("http://<host>:4000/v1/models") answered by the guest: ${JSON.stringify(loop)}`);

  // The MCP listener the same way. The worker sends the page's origin as Origin, the
  // gateway's CORS policy (start.sh put that origin in it) exposes Mcp-Session-Id, and a
  // browser MCP client can then read its session id from the cross-origin response.
  const mcpInit = await frame.evaluate(async () => {
    const r = await fetch(`http://${location.hostname}:4001/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "proxy-test", version: "1" } } }),
    });
    return { status: r.status, session: r.headers.get("mcp-session-id"), body: (await r.text()).slice(0, 160) };
  }).catch((e) => ({ error: String(e) }));
  check(mcpInit.status === 200 && /^[0-9a-f-]{36}$/.test(mcpInit.session ?? "") && /"serverInfo"/.test(mcpInit.body),
    `frame POST http://<host>:4001/mcp initialize: session id readable from the response: ${JSON.stringify(mcpInit)}`);

  // A second page with its own "VM" (a stub that answers every request with "other-vm"):
  // the frame's requests still reach only the harness page's guest.
  const otherUrl = `${site}__proxy-other.html`;
  const other = await context.newPage();
  await other.route(otherUrl, (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: `<!doctype html><meta charset="utf-8">
<script type="module">
import { startGuestProxy } from "./guest-proxy.js";
const p = await startGuestProxy({ fetch: async () => new Response("other-vm", { headers: { "content-type": "text/plain" } }) });
window.__own = await (await fetch(p.url(15000, "/config_dump"))).text();
</script>` }));
  await other.goto(otherUrl);
  const own = await until("the second page's proxy", () => other.evaluate(() => window.__own ?? null), 30000);
  check(own === "other-vm", `the second page's own mount is served by its stub: ${JSON.stringify(own)}`);
  const mixed = await frame.evaluate(async () => {
    const out = [];
    for (let i = 0; i < 12; i++) {
      const a = await (await fetch(new URL(`../config_dump?i=${i}`, document.baseURI))).text();
      const b = await (await fetch(`http://${location.hostname}:4000/v1/models?i=${i}`)).text();
      out.push(a === "other-vm" || b === "other-vm");
    }
    return out.filter(Boolean).length;
  });
  check(mixed === 0, `with a second page running a VM, ${mixed} of 24 frame requests reached it`);
  await other.close();

  // 5. Stop the worker (CDP), prove it stopped, then use the UI again.
  const cdp = await context.newCDPSession(page);
  const versions = new Map();
  cdp.on("ServiceWorker.workerVersionUpdated", ({ versions: vs }) => { for (const v of vs) versions.set(v.versionId, v); });
  await cdp.send("ServiceWorker.enable");
  await until("the worker version list", () => versions.size > 0, 5000, 50);
  await cdp.send("ServiceWorker.stopAllWorkers");
  const stopped = await until("the worker to stop", () => {
    const vs = [...versions.values()];
    return vs.length && vs.every((v) => v.runningStatus === "stopped") ? vs.map((v) => `${v.scriptURL.replace(origin, "")} ${v.status} ${v.runningStatus}`) : null;
  }, 10000, 50);
  check(true, `worker stopped: ${stopped.join(", ")}`);
  await frame.click('a[href$="/mcp/servers"]');
  await frameText(frame, /calculator[\s\S]*guest|guest[\s\S]*calculator/, "MCP servers after the stop");
  const afterStop = await frame.evaluate(async () => (await fetch(new URL("../config_dump", document.baseURI))).status);
  const running = [...versions.values()].map((v) => v.runningStatus);
  check(afterStop === 200 && running.includes("running"), `after the stop the UI navigates and fetches again (config_dump ${afterStop}); worker restarted (${running.join(", ")})`);

  // Escapes: requests of the frame that left the mount, or failed.
  const fromFrame = requests.filter((r) => r.frame.startsWith(mount));
  const off = fromFrame.filter((r) => !r.url.startsWith(mount) && !r.url.startsWith("data:") && !r.url.startsWith("blob:"));
  say(`the frame made ${fromFrame.length} requests (${fromFrame.filter((r) => r.sw).length} answered by the worker); outside the mount: ${JSON.stringify(off.map((r) => r.url.replace(origin, "")))}`);
  const ownOff = new RegExp(`^(${origin}/config_dump|http://127\\.0\\.0\\.1:4000/v1/models(\\?i=\\d+)?|http://127\\.0\\.0\\.1:4001/mcp)$`);
  check(off.every((r) => ownOff.test(r.url) && r.sw), "the only requests outside the mount are the test's own fetch(\"/config_dump\"), :4000 and :4001 calls, answered by the worker");
  const bad = fromFrame.filter((r) => r.status >= 400 || !r.sw);
  check(bad.length === 0, `every frame request answered by the worker without error${bad.length ? ": " + JSON.stringify(bad) : ""}`);

  // ---- second visit: worker already registered and controlling from the start
  const mark = serverLog.length;
  const reqMark = requests.length;
  await page.reload();
  const h2 = await loadHarness("guest and proxy after reload");
  check(harnessServed === 2, `the reload's harness came from page.route (${harnessServed} times)`);
  check(h2.controlledAtLoad, "after reload the page is controlled from load");
  frame = await until("the UI iframe after reload", uiFrame, 15000);
  await frameText(frame, /Gateway Overview/, "the UI home after reload");
  await showsConfig(frame, "reload");

  // 3. Range reads of the image while the worker controls the page: straight to the server.
  const ranges = serverLog.slice(mark).filter((l) => / GET \S*distros\/playground\.erofs\S* /.test(l));
  const erofs = requests.slice(reqMark).filter((r) => r.url.includes("/distros/playground.erofs"));
  check(ranges.length > 0 && ranges.every((l) => l.startsWith("206 ")), `the reload's boot made ${ranges.length} image requests to the server, statuses ${[...new Set(ranges.map((l) => l.slice(0, 3)))].join(",")}`);
  check(erofs.length === ranges.length && erofs.every((r) => !r.sw && r.status === 206), `page saw ${erofs.length} image responses, ${erofs.filter((r) => r.sw).length} from the service worker`);
  const serverImageBytes = ranges.reduce((n, l) => n + Number(l.split(" ")[3] || 0), 0);
  const rt = await page.evaluate(() => {
    const es = performance.getEntriesByType("resource").filter((e) => e.name.includes("/distros/playground.erofs"));
    return { n: es.length, bytes: es.reduce((s, e) => s + e.encodedBodySize, 0), viaWorker: es.filter((e) => e.workerStart > 0).length };
  });
  check(rt.bytes === serverImageBytes && rt.n === ranges.length, `Resource Timing under the worker: ${rt.n} image entries, ${rt.bytes} body bytes = server's ${serverImageBytes} (workerStart>0 on ${rt.viaWorker})`);

  // 2. Nothing of the guest reached the static server.
  const leaked = serverLog.filter((l) => /^\d{3} \w+ /.test(l)).filter((l) => {
    const p = l.split(" ")[2];
    return p.startsWith(`${BASE}guest/`) || /\/(ui|api|assets)\/|config_dump/.test(p);
  });
  const total = serverLog.filter((l) => /^\d{3} \w+ /.test(l)).length;
  check(leaked.length === 0, `none of the server's ${total} requests is a guest/UI/API path${leaked.length ? ": " + leaked.join(", ") : ""}`);

  // No page owns a VM: 503 (open the mount in a fresh tab after closing the harness).
  await page.close();
  const lone = await context.newPage();
  const r503 = await lone.goto(`${mount}15000/ui/`);
  const body503 = (await r503.text()).trim();
  check(r503.status() === 503 && r503.fromServiceWorker(), `with no harness page: ${r503.status()} "${body503}"`);
  await lone.close();

  const errs = consoleLines.filter((l) => /^(error|pageerror)/.test(l));
  if (errs.length) say("console errors:\n  " + errs.join("\n  "));
  exitCode = failures.length ? 1 : 0;
} catch (e) {
  say("ERROR", e.message);
  exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  server.kill("SIGTERM");
  say(failures.length || exitCode ? `FAILED ${failures.join("; ")}` : "OK");
  process.exit(exitCode);
}
