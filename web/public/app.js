import { CONFIG, loadSdk, bootGuest, startServices, waitForGateway, guestMemInfo } from "./guest.js";
import { metrics, mark, snapshot } from "./metrics.js";

const $ = (id) => document.getElementById(id);
// The Gateway tab's proxy (guest-proxy.js): kept out of metrics.errors.
metrics.proxy = { ready: false, error: null };
const pg = (window.__playground = {
  metrics, config: CONFIG, vm: null,
  snapshot: () => snapshot(pg.vm),
});

// ---------- status and facts ----------
function status(text, state = "loading") {
  const el = $("status");
  el.textContent = text;
  el.dataset.state = state;
}
/** A failure that stops the page: reported in metrics.errors, the status and the loading steps. */
function fail(where, err) {
  const msg = `${where}: ${err?.message ?? err}`;
  metrics.errors.push(msg);
  console.error(msg, err);
  status(msg, "error");
  stopSteps(msg);
}
const fmtMs = (v) => (v == null ? "–" : v < 1000 ? `${v} ms` : `${(v / 1000).toFixed(2)} s`);
const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1048576).toFixed(2)} MiB`);
/** The line under the boot log: what the tab downloaded and the guest's memory. */
function render() {
  snapshot(pg.vm);
  const d = metrics.download;
  const mem = metrics.memory;
  const facts = [];
  if (d.bytes) facts.push(`${fmtBytes(d.bytes)} downloaded${d.note ? "*" : ""}`);
  if (mem.configuredMiB) {
    facts.push(`guest memory ${mem.configuredMiB} MiB` + (mem.guestMemAvailableKiB ? `, ${Math.round(mem.guestMemAvailableKiB / 1024)} free` : ""));
  }
  $("facts").textContent = facts.join(" · ");
  $("facts").title = d.note ?? "";
}
setInterval(render, 1000);

// ---------- tabs ----------
// The views are stacked; inactive ones stay laid out (the admin UI loads while
// hidden) but are invisible and inert.
const TABS = ["home", "gateway"];
function showTab(name) {
  for (const t of TABS) {
    $(`tab-${t}`).setAttribute("aria-selected", String(t === name));
    $(`view-${t}`).inert = t !== name;
  }
}
for (const t of TABS) $(`tab-${t}`).addEventListener("click", () => showTab(t));

// ---------- loading steps (Home) ----------
// sdk, kernel, linux and gateway run one after the other; proxy runs once the
// gateway is ready. Each is pending, running, done or failed.
const CORE = ["sdk", "kernel", "linux", "gateway"];
const STEPS = [...CORE, "proxy"];
const steps = Object.fromEntries(STEPS.map((k) => [k, { state: "pending", t0: null, ms: null, info: "", frac: 0 }]));
const stepName = (k) => $(`step-${k}`).querySelector(".step-name").textContent;
const settled = (k) => steps[k].state === "done" || steps[k].state === "failed";
const before = (k) => (CORE.includes(k) ? CORE.slice(0, CORE.indexOf(k)) : CORE);

function showStep(k) {
  const s = steps[k];
  const el = $(`step-${k}`);
  el.dataset.state = s.state;
  el.querySelector(".step-info").textContent = s.state === "done" ? fmtMs(s.ms) + (s.info ? ` · ${s.info}` : "") : s.info;
  showBar();
}
function stepStart(k, info = "") {
  const s = steps[k];
  if (s.state !== "pending") return;
  for (const p of before(k)) stepDone(p);
  Object.assign(s, { state: "running", t0: performance.now(), info, frac: 0 });
  showStep(k);
}
/** Update a running step's note and, optionally, how far along it is (0..1). */
function stepInfo(k, info, frac) {
  const s = steps[k];
  if (s.state !== "running") return;
  s.info = info;
  if (frac != null) s.frac = Math.max(s.frac, frac);
  showStep(k);
}
function stepDone(k, info = "") {
  const s = steps[k];
  if (settled(k)) return;
  if (s.state === "pending") stepStart(k);
  Object.assign(s, { state: "done", ms: Math.round(performance.now() - s.t0), info });
  showStep(k);
}
function stepFail(k, reason) {
  if (settled(k)) return;
  Object.assign(steps[k], { state: "failed", info: reason });
  showStep(k);
}
/** After a stopping failure: running steps fail, pending ones will not start. */
let stopped = null;
function stopSteps(reason) {
  stopped ??= reason;
  for (const k of STEPS) {
    if (steps[k].state === "running") stepFail(k, reason);
    else if (steps[k].state === "pending") { steps[k].info = "not started"; showStep(k); }
  }
  showBar();
}
function showBar() {
  const coreFailed = CORE.find((k) => steps[k].state === "failed");
  let state = "running";
  let text;
  if (coreFailed) {
    state = "failed";
    text = `Failed: ${stepName(coreFailed)}: ${steps[coreFailed].info}`;
  } else if (stopped) {
    // A stopping failure after loading (the guest exited).
    state = "failed";
    text = `Failed: ${stopped}`;
  } else if (STEPS.every(settled)) {
    const failed = STEPS.filter((k) => steps[k].state === "failed");
    state = failed.length ? "partial" : "done";
    text = failed.length
      ? `Running, except: ${failed.map((k) => `${stepName(k)}: ${steps[k].info}`).join("; ")}`
      : `Everything is running (${fmtMs(Math.round(performance.now()))} after the page started loading).`;
  } else {
    const running = STEPS.filter((k) => steps[k].state === "running");
    text = running.length ? running.map((k) => `${stepName(k)}: ${steps[k].info || "…"}`).join(" · ") : "Starting…";
  }
  const pct = state === "running"
    ? Math.round((100 * STEPS.reduce((n, k) => n + (settled(k) ? 1 : steps[k].state === "running" ? steps[k].frac : 0), 0)) / STEPS.length)
    : 100;
  const bar = $("progress");
  bar.dataset.state = state;
  bar.setAttribute("aria-valuenow", String(pct));
  $("progress-fill").style.width = `${pct}%`;
  $("progress-text").textContent = text;
}

// ---------- Gateway tab ----------
// guest-proxy.js serves guest ports to the iframe through a service worker.
// A failure here fails only its own step: the rest of the page still works.
async function startAdminUi(vm) {
  const msg = $("admin-msg");
  msg.textContent = "Starting the proxy to the admin UI…";
  stepStart("proxy", "registering the service worker");
  const { port, path } = CONFIG.adminUi;
  try {
    const mod = await import("./guest-proxy.js");
    const proxy = await Promise.race([
      mod.startGuestProxy(vm),
      new Promise((_, rej) => setTimeout(() => rej(new Error("the proxy did not start within 30 s")), 30000)),
    ]);
    const frame = $("admin-frame");
    frame.src = proxy.url(port, path);
    frame.hidden = false;
    msg.hidden = true;
    // The About page's buttons open a page of the admin UI in the Gateway tab.
    for (const b of document.querySelectorAll("[data-open]")) {
      b.disabled = false;
      b.addEventListener("click", () => { frame.src = proxy.url(port, b.dataset.open); showTab("gateway"); });
    }
    // The metrics are plain text: a link to the guest port, served by the same worker.
    const link = $("metrics-link");
    link.href = proxy.url(CONFIG.metrics.port, CONFIG.metrics.path);
    link.removeAttribute("aria-disabled");
    metrics.proxy.ready = true;
    stepDone("proxy");
  } catch (e) {
    const err = e?.message ?? String(e);
    metrics.proxy.error = err;
    console.warn("admin UI proxy:", err);
    stepFail("proxy", err);
    msg.classList.add("error");
    msg.textContent = `The admin UI cannot be shown here: ${err}. agentgateway still runs in the guest (port ${port}, ${path}).`;
  }
}

// ---------- boot ----------
async function main() {
  metrics.mode = CONFIG.worker ? "worker" : "inline";
  $("boot-mode").textContent = CONFIG.worker ? "kernel in a worker" : "kernel on the page's thread";
  stepStart("sdk");
  let sdk;
  try {
    sdk = await loadSdk();
    mark("sdkLoaded");
    stepDone("sdk");
  } catch (e) {
    return fail("loading the SDK", e);
  }
  const support = await sdk.checkSupport();
  metrics.jspi = support.jspi;
  if (!support.ok) {
    const list = $("home-problems-list");
    for (const p of support.problems) {
      const li = document.createElement("li");
      li.textContent = p;
      list.append(li);
    }
    $("home-problems").hidden = false;
    stepFail("kernel", "this browser cannot run the guest");
    return fail("unsupported browser", support.problems.join("; ") + " (JSPI is in Chrome/Edge 137+, Firefox 153+, Safari 27+)");
  }

  status("Downloading the kernel…");
  stepStart("kernel", "downloading");
  let vm;
  try {
    vm = await bootGuest({
      onProgress(p) {
        metrics.boot.stages[p.stage === "download" ? `download:${p.what}` : p.stage] = Math.round(performance.now());
        if (p.stage === "download") {
          const pct = p.total ? Math.round((100 * p.loaded) / p.total) : null;
          if (pct != null) status(`Downloading the ${p.what}… ${pct}%`);
          stepInfo("kernel", pct != null ? `downloading the ${p.what}: ${pct}% of ${fmtBytes(p.total)}` : `downloading the ${p.what}: ${fmtBytes(p.loaded)}`,
            p.total ? (0.8 * p.loaded) / p.total : null);
        } else if (p.stage === "compile") {
          status("Compiling the kernel…");
          stepInfo("kernel", "compiling");
        } else if (p.stage === "compiled") {
          stepDone("kernel");
          stepStart("linux", "starting");
        } else if (p.stage === "memory" || p.stage === "instantiate" || p.stage === "start") {
          stepStart("linux", "starting");
          if (p.stage === "start") { status("Starting Linux…"); stepInfo("linux", "booting", 0.5); }
        }
      },
    });
  } catch (e) {
    return fail("boot", e);
  }
  pg.vm = vm;
  mark("kernelBooted");
  stepDone("linux");
  vm.exited.then((r) => fail("guest exited", `${r.kind ?? ""} ${r.code ?? ""} ${r.reason ?? ""}`.trim()));
  render();

  status("Starting the gateway…");
  stepStart("gateway", "starting the services");
  const services = (async () => {
    const r = await startServices(vm);
    if (r.exitCode !== 0) throw new Error(`start command exited ${r.exitCode}: ${(r.stderr || r.stdout).trim().slice(0, 400)}`);
    stepInfo("gateway", "waiting for the gateway", 0.7);
    await waitForGateway(vm);
    mark("gatewayReady");
    stepDone("gateway");
  })();

  try {
    await services;
    status("Ready", "ready");
    startAdminUi(vm);
  } catch (e) {
    fail("gateway", e);
    $("admin-msg").textContent = "The gateway did not start.";
  }
  guestMemInfo(vm).then((m) => {
    metrics.memory.guestMemTotalKiB = m.MemTotal;
    metrics.memory.guestMemAvailableKiB = m.MemAvailable;
    render();
  }, () => {});
  render();
}
showBar();
main();
