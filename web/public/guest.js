// Everything about the guest: which images it boots, how its services start and
// where the page reaches them. The rest of the page only calls the functions below.

// ======================================================================
// CONFIG: the only part to edit when switching images.
// URLs are relative to this page (it may be served under /<repo>/).
// ======================================================================
export const CONFIG = {
  // unkernel's browser entry (copied by web/sync-assets.mjs).
  sdkUrl: "./unkernel/web.mjs",
  // The root image: the "kwroot" erofs built by image/build.mjs (Alpine, Node,
  // agentgateway and the files of guest/), served with Range support and read lazily.
  distro: "./distros/playground.erofs",
  // Extra disks (/dev/wdb, ...), as SDK disk specs. Relative URLs are resolved
  // against the page. Example: { kind: "http", url: "./disks/playground.ext4", readOnly: true }
  disks: [],
  // Guest memory in MiB (null: the SDK's autoMemoryMiB()).
  memoryMiB: 512,
  // false: the kernel runs inline on the page's thread (one CPU).
  // true: in a Web Worker (experimental in the SDK).
  worker: false,
  // Brings the guest services up (mockllm and agentgateway); exits 0 once they listen.
  // PLAYGROUND_ORIGIN is this page's origin: start.sh puts it into the gateway's CORS
  // policies, which the admin UI's playgrounds need (an origin has no quote characters).
  start: { command: `PLAYGROUND_ORIGIN='${location.origin}' sh /opt/playground/start.sh`, user: "root" },
  // agentgateway's LLM listener: the page waits for this port before it calls the gateway up.
  llmPort: 4000,
  // agentgateway's admin UI, shown in the Gateway tab through guest-proxy.js.
  adminUi: { port: 15000, path: "/ui/" },
  // agentgateway's Prometheus metrics, linked from the About page.
  metrics: { port: 15020, path: "/metrics" },
  // How long to wait for the LLM port to accept connections after start.
  gatewayTimeoutMs: 120000,
};

let sdk;

/** Load the SDK (a dynamic import, so the page can report its timing). */
export async function loadSdk() {
  sdk ??= await import(new URL(CONFIG.sdkUrl, import.meta.url).href);
  return sdk;
}

const abs = (u) => new URL(u, document.baseURI).href;

/**
 * The image's URL with its ETag as a query, so each build of the image has its own URL.
 * Without it, a browser that cached ranges of an older image asks for the next ones with
 * If-Range and its old ETag, gets the whole new file (200, not 206), and the boot fails
 * with "server does not support Range requests" until the page is loaded again.
 * One 1-byte request, never cached; on any failure the plain URL is used.
 */
async function versioned(url) {
  try {
    const r = await fetch(url, { headers: { range: "bytes=0-0" }, cache: "no-store" });
    await r.arrayBuffer();
    const tag = (r.headers.get("etag") ?? r.headers.get("last-modified") ?? "").replace(/[^\w.-]/g, "");
    if (r.status === 206 && tag) return `${url}?v=${tag}`;
  } catch {}
  return url;
}

/** Boot the guest. onProgress gets the SDK's BootProgress objects. */
export async function bootGuest({ onProgress, log } = {}) {
  const { createKernel } = await loadSdk();
  const disks = CONFIG.disks.map((d) => (d && typeof d === "object" && "url" in d ? { ...d, url: abs(d.url) } : d));
  const opts = {
    distro: await versioned(abs(CONFIG.distro)),
    disks,
    worker: CONFIG.worker,
    onProgress,
    log: log ?? ((m) => console.log("[unkernel]", m)),
  };
  if (CONFIG.memoryMiB) opts.memoryMiB = CONFIG.memoryMiB;
  return createKernel(opts);
}

/** Bring the services up with the image's start command. Resolves with exec's result. */
export async function startServices(vm) {
  return vm.exec("sh", ["-c", CONFIG.start.command], { user: CONFIG.start.user });
}

/** Wait until agentgateway's LLM port accepts a TCP connection. */
export async function waitForGateway(vm, { timeoutMs = CONFIG.gatewayTimeoutMs } = {}) {
  const port = CONFIG.llmPort;
  const until = performance.now() + timeoutMs;
  let last;
  while (performance.now() < until) {
    try {
      const sock = await vm.connect(port);
      sock.close();
      return;
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw new Error(`nothing listens on guest port ${port} after ${timeoutMs} ms (${last?.message ?? "timeout"})`);
}

/** Guest memory as the guest sees it (kB from /proc/meminfo). */
export async function guestMemInfo(vm) {
  const r = await vm.exec("sh", ["-c", "grep -E '^(MemTotal|MemAvailable):' /proc/meminfo"]);
  const out = {};
  for (const m of r.stdout.matchAll(/^(\w+):\s+(\d+) kB/gm)) out[m[1]] = Number(m[2]);
  return out;
}
