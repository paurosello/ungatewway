#!/usr/bin/env node
// Smoke test in the installed Google Chrome (headless, playwright-core, no
// downloaded browsers): serve web/public, boot the guest, follow the loading
// steps on the About page, send a chat message and call an MCP tool from the admin UI's
// playgrounds in the Gateway tab, find them in its Logs page and the metrics, print
// the metrics. Commands in the guest run with window.__playground.vm.exec().
//
//   BASE=/ungatewway/   serve and load the page under a path prefix
//   COI=1               serve with COOP/COEP (cross-origin isolation)
//   WORKER=1            CONFIG.worker = true for this run        } these rewrite guest.js in
//   EXTRADISK=1         CONFIG.disks = [the image over HTTP]     } flight; the file is untouched
//   NOJSPI=1            hide WebAssembly.Suspending: expect the unsupported-browser message on About
//   NOPROXY=404|throw   answer guest-proxy.js with a 404, or with a module whose
//                       startGuestProxy throws (the Gateway tab's fallback)
//   HOSTED=1            as on GitHub Pages: https, on a host name that is not loopback
//                       (https://pages.test:<port>, a certificate made with openssl for this
//                       run, Chrome told to resolve the name to 127.0.0.1 and accept it)
//   HEADED=1            show the browser
//
// The Gateway tab's iframe is checked only when guest-proxy.js started
// (metrics.proxy.ready); otherwise the run checks that its loading step failed
// and its message, prints "proxy not available" and goes on.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const BASE = (() => {
  let b = process.env.BASE || "/";
  if (!b.startsWith("/")) b = "/" + b;
  return b.endsWith("/") ? b : b + "/";
})();
const flag = (n) => /^(1|true)$/i.test(process.env[n] || "");
const COI = flag("COI");
const WORKER = flag("WORKER");
const EXTRADISK = flag("EXTRADISK");
const NOJSPI = flag("NOJSPI");
const NOPROXY = /^(404|throw)$/.test(process.env.NOPROXY || "") ? process.env.NOPROXY : "";
const HOSTED = flag("HOSTED");
const HOSTED_NAME = "pages.test";
const T0 = Date.now();
const say = (...a) => console.log(`[smoke +${((Date.now() - T0) / 1000).toFixed(1)}s]`, ...a);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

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
    await pause(everyMs);
  }
}

const failures = [];
const check = (ok, msg) => { say(ok ? "PASS" : "FAIL", msg); if (!ok) failures.push(msg); };

const port = await freePort();
const serverLog = [];
// HOSTED: a key and a self-signed certificate for this run only.
const tlsDir = HOSTED ? mkdtempSync(join(tmpdir(), "ungw-tls-")) : null;
const tls = {};
if (HOSTED) {
  tls.TLS_KEY = join(tlsDir, "key.pem");
  tls.TLS_CERT = join(tlsDir, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${HOSTED_NAME}`,
    "-addext", `subjectAltName=DNS:${HOSTED_NAME}`, "-keyout", tls.TLS_KEY, "-out", tls.TLS_CERT], { stdio: "ignore" });
}
const server = spawn(process.execPath, [fileURLToPath(new URL("../serve.mjs", import.meta.url))], {
  env: { ...process.env, PORT: String(port), BASE, COI: COI ? "1" : "", QUIET: "", TLS_KEY: "", TLS_CERT: "", ...tls },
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
  const origin = HOSTED ? `https://${HOSTED_NAME}:${port}` : `http://127.0.0.1:${port}`;
  const url = `${origin}${BASE}`;
  const variant = { COI, WORKER, EXTRADISK, NOJSPI, NOPROXY, HOSTED };
  say(`server pid ${server.pid} at ${url}; variant ${JSON.stringify(variant)}`);

  browser = await chromium.launch({
    channel: "chrome", headless: !process.env.HEADED,
    args: HOSTED ? [`--host-resolver-rules=MAP ${HOSTED_NAME} 127.0.0.1`, "--ignore-certificate-errors"] : [],
  });
  say(`chrome ${browser.version()}`);
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const consoleLines = [];
  const requests = [];
  const bad = [];
  const frameBad = []; // responses inside the admin UI iframe, reported on their own
  const inFrame = (r) => { try { return r.frame() !== page.mainFrame(); } catch { return false; } };
  page.on("console", (m) => consoleLines.push(`${m.type()}: ${m.text()}`));
  page.on("pageerror", (e) => consoleLines.push(`pageerror: ${e.message}`));
  page.on("request", (r) => requests.push(r.url()));
  page.on("response", (r) => { if (r.status() >= 400) (inFrame(r) ? frameBad : bad).push(`${r.status()} ${r.url()}`); });
  page.on("requestfailed", (r) => (inFrame(r) ? frameBad : bad).push(`failed ${r.url()} ${r.failure()?.errorText}`));

  if (NOPROXY) {
    await page.route("**/guest-proxy.js", (route) => NOPROXY === "404"
      ? route.fulfill({ status: 404, contentType: "text/plain", body: "not found\n" })
      : route.fulfill({ status: 200, contentType: "text/javascript", body: 'export async function startGuestProxy() { throw new Error("smoke: NOPROXY=throw"); }\n' }));
  }

  // Config variants: rewrite the CONFIG object of guest.js in flight.
  const edits = [];
  if (WORKER) edits.push(["worker: false,", "worker: true,"]);
  if (EXTRADISK) edits.push(["disks: [],", 'disks: [{ kind: "http", url: "./distros/playground.erofs", readOnly: true }],']);
  if (edits.length) {
    await page.route("**/guest.js", async (route) => {
      const res = await route.fetch();
      let body = await res.text();
      for (const [from, to] of edits) {
        if (!body.includes(from)) throw new Error(`guest.js has no "${from}"`);
        body = body.replace(from, to);
      }
      await route.fulfill({ response: res, body });
    });
  }
  if (NOJSPI) await page.addInitScript(() => { delete WebAssembly.Suspending; delete WebAssembly.promising; });
  // Every value the loading bar shows, in order.
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const seen = (window.__bar = []);
    document.addEventListener("DOMContentLoaded", () => {
      const el = document.getElementById("progress");
      if (!el) return;
      new MutationObserver(() => seen.push(Number(el.getAttribute("aria-valuenow")))).observe(el, { attributes: true, attributeFilter: ["aria-valuenow"] });
    });
  });

  // The page's views and loading steps, as the DOM shows them.
  const ui = () => page.evaluate(() => ({
    selected: [...document.querySelectorAll('[role="tab"][aria-selected="true"]')].map((t) => t.textContent.trim()),
    visible: [...document.querySelectorAll(".view")].filter((v) => !v.inert && getComputedStyle(v).visibility === "visible").map((v) => v.id),
    steps: [...document.querySelectorAll("#steps li")].map((li) => ({ id: li.id.replace(/^step-/, ""), state: li.dataset.state, info: li.querySelector(".step-info").textContent })),
    bar: document.getElementById("progress").dataset.state,
    barText: document.getElementById("progress-text").textContent,
  }));
  const fmtSteps = (s) => s.steps.map((x) => `${x.id}=${x.state}${x.info ? ` (${x.info})` : ""}`).join(", ");

  await page.goto(url);
  const env = await page.evaluate(() => ({ crossOriginIsolated: self.crossOriginIsolated, sharedArrayBuffer: typeof SharedArrayBuffer === "function" }));
  say("page env", JSON.stringify(env));
  const ui0 = await ui();
  check(ui0.selected.join() === "About" && ui0.visible.join() === "view-home" && ui0.steps.length === 5,
    `About is the view on load (tab ${ui0.selected}, visible ${ui0.visible}) with ${ui0.steps.length} loading steps`);

  if (NOJSPI) {
    const st = await until("the unsupported message", () => page.evaluate(() => {
      const el = document.getElementById("status");
      return el.dataset.state === "error" ? el.textContent : null;
    }), 15000);
    check(/unsupported browser/i.test(st), `status shows: ${st}`);
    const home = await page.evaluate(() => {
      const el = document.getElementById("home-problems");
      return { shown: !el.hidden && el.getBoundingClientRect().height > 0, text: el.innerText, problems: [...el.querySelectorAll("li")].map((li) => li.textContent) };
    });
    check(home.shown && /cannot run the guest/.test(home.text) && home.problems.length > 0, `About shows: ${JSON.stringify(home.text)}`);
    const u = await ui();
    check(u.selected.join() === "About" && u.bar === "failed" && u.steps.find((s) => s.id === "kernel").state === "failed",
      `loading bar ended failed: ${u.barText}; steps ${fmtSteps(u)}`);
    exitCode = failures.length ? 1 : 0;
  } else {
    try {
      await until("the gateway", () => page.evaluate(() => {
        const m = window.__playground?.metrics;
        if (m?.errors?.length) throw new Error(m.errors.join("; "));
        return m?.timings.gatewayReady != null;
      }), 210000);
    } catch (e) {
      say("console so far:\n  " + consoleLines.slice(-40).join("\n  "));
      const diag = await page.evaluate(() => ({
        status: document.getElementById("status")?.textContent,
        metrics: window.__playground?.metrics,
      })).catch((x) => ({ evalError: String(x) }));
      say("page state: " + JSON.stringify(diag));
      say("steps: " + await ui().then(fmtSteps, (x) => String(x)));
      say("server log tail:\n  " + serverLog.slice(-15).join("\n  "));
      throw e;
    }
    const gwReadyAt = await page.evaluate(() => window.__playground.metrics.timings.gatewayReady);
    const bytesAtGateway = await page.evaluate(() => window.__playground.snapshot().download.bytes);
    say(`gateway ready at ${gwReadyAt} ms; page downloaded ${bytesAtGateway} bytes`);

    // A command in the guest, as root, through vm.exec.
    const sh = (cmd) => page.evaluate(async (c) => {
      const r = await window.__playground.vm.exec("sh", ["-c", c], { user: "root" });
      return { exitCode: r.exitCode, stdout: String(r.stdout), stderr: String(r.stderr) };
    }, cmd);
    {
      const r = await sh("echo smoke-$((6*7)); cat /etc/alpine-release");
      check(r.exitCode === 0 && /^smoke-42\n\d+\.\d+\.\d+\n$/.test(r.stdout), `vm.exec ran a command: ${JSON.stringify(r.stdout)}`);
    }
    if (EXTRADISK) {
      const r = await sh("test -b /dev/wdb && echo disk-$((1+1))-ok $(cat /sys/block/wdb/size)");
      check(/^disk-2-ok \d+$/m.test(r.stdout), "extra disk attached: " + JSON.stringify(r.stdout.trim()));
    }

    // Every loading step ends; the bar reaches its end state; About stays selected.
    const done = await until("every loading step to end", async () => {
      const u = await ui();
      return u.steps.every((s) => s.state === "done" || s.state === "failed") ? u : null;
    }, 60000).catch(async () => ui());
    const proxyStep = done.steps.find((s) => s.id === "proxy");
    const others = done.steps.filter((s) => s.id !== "proxy");
    if (NOPROXY) {
      check(others.every((s) => s.state === "done") && proxyStep.state === "failed" && done.bar === "partial",
        `loading steps: ${fmtSteps(done)}; bar ${done.bar}: ${done.barText}`);
    } else {
      check(done.steps.every((s) => s.state === "done" && /\d (ms|s)/.test(s.info)) && done.bar === "done",
        `loading steps: ${fmtSteps(done)}; bar ${done.bar}: ${done.barText}`);
    }
    check(done.selected.join() === "About" && done.visible.join() === "view-home", `About is still the view after loading (tab ${done.selected})`);
    {
      const seen = await page.evaluate(() => window.__bar);
      const back = seen.findIndex((v, i) => i > 0 && v < seen[i - 1]);
      check(seen.length > 0 && back < 0 && seen[seen.length - 1] === 100, `loading bar only moved forward: ${seen.join(" ")}`);
    }

    // The tabs switch; the active view is the only one shown.
    for (const [tab, view] of [["gateway", "view-gateway"], ["home", "view-home"]]) {
      await page.click(`#tab-${tab}`);
      const u = await ui();
      check(u.visible.join() === view && u.selected.length === 1, `tab ${tab}: shows ${u.visible} (selected ${u.selected})`);
    }

    // The Gateway tab: only when guest-proxy.js started.
    const proxy = await until("the proxy to settle", () => page.evaluate(() => {
      const p = window.__playground.metrics.proxy;
      return p.ready || p.error ? { ...p } : null;
    }), 45000).catch(() => ({ ready: false, error: "still pending after 45 s" }));
    await page.click("#tab-gateway");
    if (proxy.ready) {
      // Text that appears only after the UI's API calls through the proxy: the
      // home page's MCP count, then the LLM models page listing mock-gpt.
      const frame = await (await page.$("#admin-frame")).contentFrame();
      const frameText = (re, what) => until(what, async () => {
        const v = await frame.evaluate(() => ({ url: location.href, title: document.title, text: (document.body?.innerText ?? "").replace(/\s+/g, " ").trim() })).catch(() => null);
        return v && re.test(v.text) ? v : null;
      }, 60000).catch((e) => ({ error: e.message }));
      const home = await frameText(/2 configured servers/, "the admin UI home page's MCP servers");
      let models = { error: "home page did not load" };
      if (!home.error) {
        await frame.goto(new URL("llm/models", home.url).href).catch(() => {});
        models = await frameText(/mock-gpt/, "the admin UI's LLM models page");
      }
      const box = await page.evaluate(() => {
        const f = document.getElementById("admin-frame").getBoundingClientRect();
        const v = document.getElementById("view-gateway").getBoundingClientRect();
        return { f: [f.width, f.height].map(Math.round), v: [v.width, v.height].map(Math.round) };
      });
      const ok = !home.error && !models.error && box.f[0] > box.v[0] - 40 && box.f[1] > box.v[1] - 40;
      const msg = `Gateway tab shows the admin UI (iframe ${box.f.join("x")} in a ${box.v.join("x")} view): home ${home.url ?? home.error} (${JSON.stringify(home.text?.slice(0, 80) ?? "")}), models page ${models.url ?? models.error} lists mock-gpt`;
      if (COI && !ok) say(`NOTE under COI=1 the iframe does not load (the worker's responses carry no COEP/CORP): ${msg}`);
      else check(ok, msg);
    } else {
      const shown = await page.textContent("#admin-msg");
      say(`NOTE proxy not available (${proxy.error}); the Gateway tab says: ${JSON.stringify(shown)}`);
      check(/cannot be shown/.test(shown ?? ""), "Gateway tab explains that the admin UI is unavailable");
    }

    const gwErrors = await page.evaluate(() => window.__playground.metrics.errors);
    check(gwErrors.length === 0, `gateway started${gwErrors.length ? ": " + gwErrors.join("; ") : ""}`);

    // The gateway's playgrounds, logs and metrics, opened with the About page's buttons. The
    // playgrounds call the gateway's own listeners (http://<host>:4000 and :4001); sw.js
    // answers those from the guest. Skipped when the admin UI is not shown.
    // (HOSTED: the admin UI names the site's host, and its http:// calls are upgraded to https.)
    const guestCall = HOSTED ? /^https:\/\/pages\.test:(4000|4001)\// : /^http:\/\/(localhost|127\.0\.0\.1):(4000|4001)\//;
    const aboutButtons = () => page.evaluate(() => [...document.querySelectorAll("button[data-open]")].map((b) => b.disabled));
    if (proxy.ready && !COI) {
      const frame = await (await page.$("#admin-frame")).contentFrame();
      const text = () => frame.evaluate(() => (document.body?.innerText ?? "").replace(/\s+/g, " ").trim()).catch(() => "");
      const shows = (re, what, ms = 60000) => until(what, async () => { const t = await text(); return re.test(t) ? { text: t } : null; }, ms).catch((e) => ({ error: e.message }));
      const open = async (path, heading) => {
        await page.click("#tab-home");
        await page.click(`.try button[data-open="${path}"]`);
        const u = await ui();
        const at = await shows(heading, `the admin UI's ${path}`);
        return { ...at, tab: u.selected.join(), view: u.visible.join(), url: frame.url() };
      };
      const NO_CORS = /Browser access is not allowed/;
      check((await aboutButtons()).every((d) => !d), "the About page's buttons are enabled once the admin UI is reachable");

      // LLM: a message from the Chat Playground comes back as mockllm's echo.
      const nonce = `smoke-${Date.now().toString(36)}`;
      const chatPage = await open("/ui/llm/playground", /LLM Playground/);
      let chat = { error: chatPage.error };
      if (!chatPage.error) {
        const box = frame.getByPlaceholder("Ask a test question...");
        await box.fill(`hello ${nonce}`);
        await box.press("Enter");
        chat = await shows(new RegExp(`You said: "hello ${nonce}"\\. This reply comes from mockllm`), "mockllm's reply in the Chat Playground");
      }
      const chatWarn = NO_CORS.test(await text());
      check(!chat.error && !chatWarn && chatPage.tab === "Gateway" && chatPage.view === "view-gateway" && chatPage.url.endsWith("/ui/llm/playground"),
        `Chat Playground (button opened ${chatPage.url} in tab ${chatPage.tab}): ${chat.error ?? "mockllm echoed the message through the gateway"}${chatWarn ? "; CORS warning shown" : ""}`);

      // MCP: the Tool Playground opens a session, lists the tools and calls one.
      const toolPage = await open("/ui/mcp/playground", /MCP Playground/);
      const toolWarn = NO_CORS.test(await text());
      let tools = { error: toolPage.error };
      let call = { error: "not tried" };
      if (!toolPage.error) {
        await frame.getByRole("button", { name: "Initialize" }).click();
        tools = await shows(/4 tools discovered.*calculator_add.*calculator_multiply.*guest_uname.*guest_memory/, "the Tool Playground's tool list");
      }
      if (!tools.error) {
        // calculator_add is selected first: its two arguments are the form's last two inputs.
        const fields = frame.locator("main input");
        const n = await fields.count();
        await fields.nth(n - 2).fill("40");
        await fields.nth(n - 1).fill("2");
        await frame.getByRole("button", { name: "Call tool" }).click();
        call = await shows(/Tool output 42\b/, "calculator_add's result");
      }
      check(!tools.error && !call.error && !toolWarn,
        `Tool Playground: ${tools.error ?? "session opened, 4 tools listed"}; calculator_add(40, 2): ${call.error ?? "42"}${toolWarn ? "; CORS warning shown" : ""}`);

      // Observability: the chat request is on the Logs page, the MCP call in the metrics.
      const logsPage = await open("/ui/llm/logs", /Inspect recent LLM calls/);
      let logged = { error: logsPage.error };
      if (!logsPage.error) {
        logged = await until("the chat request on the Logs page", async () => {
          const t = await text();
          if (/mock-gpt/.test(t)) return { text: t };
          await frame.getByRole("button", { name: "Refresh" }).click().catch(() => {});
          return null;
        }, 30000, 1000).catch((e) => ({ error: e.message }));
      }
      check(!logged.error, `Logs page lists the chat request: ${logged.error ?? (/Showing \d+ recent calls?/.exec(logged.text)?.[0] ?? "mock-gpt row shown")}`);
      const analytics = await open("/ui/llm/analytics", /\d+ tokens \/ \d+ calls?/);
      check(!analytics.error, `Analytics page: ${analytics.error ?? /\d+ tokens \/ \d+ calls?/.exec(analytics.text)[0]}`);
      const prom = await page.evaluate(async () => {
        const a = document.getElementById("metrics-link");
        const r = await fetch(a.href);
        const lines = (await r.text()).split("\n");
        return {
          href: a.href, status: r.status, disabled: a.getAttribute("aria-disabled"),
          mcp: lines.filter((l) => /^agentgateway_mcp/.test(l)).length,
          llm: lines.filter((l) => /^agentgateway_\S*gen_ai/.test(l)).length,
        };
      });
      check(prom.status === 200 && prom.mcp > 0 && prom.llm > 0 && !prom.disabled,
        `Metrics link ${prom.href}: HTTP ${prom.status}, ${prom.mcp} MCP and ${prom.llm} LLM sample lines`);
      await page.click("#tab-home");
      if (frameBad.length) say(`admin UI frame: ${frameBad.length} failed or 4xx/5xx responses: ${frameBad.join(", ")}`);
    } else if (!proxy.ready) {
      check((await aboutButtons()).every((d) => d), "the About page's buttons stay disabled without the admin UI");
    }

    // Every request stays on this origin, under the prefix, except the playgrounds' calls
    // to the gateway's ports (the worker answers them: nothing on this machine is asked).
    const calls = requests.filter((u) => guestCall.test(u));
    const off = requests.filter((u) => !(u.startsWith(url) || u.startsWith("blob:") || u.startsWith("data:") || guestCall.test(u)));
    check(off.length === 0, `all ${requests.length} requests are local: under ${BASE}, plus ${calls.length} playground calls to the gateway's ports${off.length ? "; others: " + off.join(", ") : ""}`);
    // Without the proxy module, its own 404 is expected (and reported).
    const proxyMissing = bad.filter((l) => !proxy.ready && /^(404|failed) .*\/guest-proxy\.js( |$)/.test(l));
    if (proxyMissing.length) say(`NOTE expected while guest-proxy.js is absent: ${proxyMissing.join(", ")}`);
    const badRest = bad.filter((l) => !proxyMissing.includes(l));
    check(badRest.length === 0, `no failed or 4xx/5xx responses${badRest.length ? ": " + badRest.join(", ") : ""}`);

    await pause(1500);
    const metrics = await page.evaluate(() => JSON.parse(JSON.stringify(window.__playground.snapshot())));
    // Bytes the server actually sent (bodies), against the page's Resource Timing.
    const sent = serverLog.filter((l) => /^\d{3} (GET|HEAD) /.test(l)).map((l) => l.split(" "));
    const serverBytes = sent.reduce((n, p) => n + Number(p[3] || 0), 0);
    metrics.server = { requests: sent.length, bodyBytes: serverBytes, statuses: sent.reduce((o, p) => ((o[p[0]] = (o[p[0]] || 0) + 1), o), {}) };
    const diff = Math.abs(metrics.download.bodyBytes - serverBytes);
    if (WORKER) say(`worker mode: page body bytes ${metrics.download.bodyBytes} vs server bytes ${serverBytes} (the worker's own fetches are not in the page's Resource Timing)`);
    else check(diff <= Math.max(4096, serverBytes * 0.01), `page body bytes ${metrics.download.bodyBytes} vs server bytes ${serverBytes} (diff ${diff})`);
    const errs = consoleLines.filter((l) => /^(error|pageerror)/.test(l));
    if (errs.length) say("console errors:\n  " + errs.join("\n  "));
    console.log("METRICS " + JSON.stringify(metrics));

    // A second load, controlled by guest-proxy's service worker from the start:
    // the image's range requests must still be counted exactly.
    if (proxy.ready && !WORKER) {
      // Leave the page first so its last requests end and are logged, then load it again.
      await page.goto("about:blank");
      await pause(1000);
      const from = serverLog.length;
      const page2 = page;
      await page2.goto(url);
      await until("the gateway in the second load", () => page2.evaluate(() => window.__playground?.metrics?.timings.gatewayReady != null), 240000);
      await pause(1500);
      const pg2 = await page2.evaluate(() => ({
        controlled: !!navigator.serviceWorker?.controller,
        image: performance.getEntriesByType("resource").filter((e) => /\.erofs$/.test(new URL(e.name).pathname)).reduce((n, e) => n + (e.encodedBodySize || 0), 0),
        imageRequests: performance.getEntriesByType("resource").filter((e) => /\.erofs$/.test(new URL(e.name).pathname)).length,
        total: window.__playground.snapshot().download.bytes,
      }));
      const srvLines = serverLog.slice(from).map((l) => l.split(" ")).filter((p) => /^\d{3}$/.test(p[0]) && /\.erofs(\?|$)/.test(p[2]));
      // Under the worker, Chrome sometimes sends one image range request more than
      // the page made (seen: one 1 MiB request, sometimes aborted), which Resource
      // Timing cannot show. Without the worker the two counts match exactly, so a
      // gap here is the worker's: reported as a NOTE with its size, not a failure.
      const srvImage = srvLines.reduce((n, p) => n + Number(p[3] || 0), 0);
      const aborted = srvLines.filter((p) => p[4] === "aborted").length;
      const line = `second load: image body bytes ${pg2.image} in ${pg2.imageRequests} Resource Timing entries vs server ${srvImage} in ${srvLines.length} requests (${aborted} aborted; page total ${pg2.total})`;
      check(pg2.controlled, "second load is controlled by the service worker");
      if (Math.abs(pg2.image - srvImage) <= 4096) check(true, line);
      else if (pg2.image < srvImage && srvLines.length > pg2.imageRequests) say(`NOTE ${line}: the server sent ${srvImage - pg2.image} bytes in ${srvLines.length - pg2.imageRequests} request(s) the page cannot see`);
      else check(false, line);
    }
    exitCode = failures.length ? 1 : 0;
  }
} catch (e) {
  say("ERROR", e.message);
  exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  server.kill("SIGTERM");
  if (tlsDir) rmSync(tlsDir, { recursive: true, force: true });
  say(failures.length || exitCode ? `FAILED ${failures.join("; ")}` : "OK");
  process.exit(exitCode);
}
