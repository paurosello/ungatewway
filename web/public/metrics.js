// Page metrics: download volume from Resource Timing, milestone timings
// (ms since navigation start), isolation flags and guest memory.
// Exposed as window.__playground.metrics for automated tests.

// Range requests to the disk image are many entries: lift the 250-entry default.
performance.setResourceTimingBufferSize?.(100000);

// The observer is the only source of resource entries, so each is counted once.
// (Entries cannot be told apart by URL and start time: parallel range requests
// to one image share both, since start times are coarsened without isolation.)
const entries = [...performance.getEntriesByType("navigation")];
const observer = new PerformanceObserver((l) => entries.push(...l.getEntries()));
observer.observe({ type: "resource", buffered: true });

export const metrics = {
  timings: {
    sdkLoaded: null,
    kernelBooted: null,
    gatewayReady: null,
  },
  boot: { stages: {} },
  download: {},
  crossOriginIsolated: self.crossOriginIsolated === true,
  sharedArrayBuffer: typeof SharedArrayBuffer === "function",
  jspi: null,
  mode: null,
  memory: {},
  vmStats: null,
  errors: [],
};

export function mark(name) {
  if (metrics.timings[name] == null) metrics.timings[name] = Math.round(performance.now());
  return metrics.timings[name];
}

/**
 * Bytes per entry: transferSize (on the wire, headers included) when the
 * browser reports it; 0 there means a cache hit or an unreported size, so
 * fall back to encodedBodySize, then decodedBodySize, and count the fallbacks.
 */
export function downloadSummary() {
  entries.push(...observer.takeRecords());
  let transfer = 0, body = 0, counted = 0, fallbacks = 0, cacheHits = 0, ranges = 0;
  const byFile = {};
  for (const e of entries) {
    const enc = e.encodedBodySize || 0;
    let bytes = e.transferSize || 0;
    if (bytes === 0) {
      if (e.deliveryType === "cache") cacheHits++;
      bytes = enc || e.decodedBodySize || 0;
      if (bytes) fallbacks++;
    }
    transfer += bytes;
    body += enc || e.decodedBodySize || 0;
    counted++;
    let file;
    try {
      const u = new URL(e.name);
      file = u.protocol.startsWith("http") ? u.pathname.split("/").slice(-2).join("/") : u.protocol;
    } catch { file = e.name; }
    const f = (byFile[file] ??= { requests: 0, bytes: 0 });
    f.requests++;
    f.bytes += bytes;
    if (/\.(erofs|ext4|img)$/.test(file)) ranges++;
  }
  return {
    bytes: transfer,
    bodyBytes: body,
    requests: counted,
    diskRequests: ranges,
    sizeFallbacks: fallbacks,
    cacheHits,
    byFile,
    note: metrics.mode === "worker"
      ? "worker mode: the kernel worker's own fetches (disk ranges) are not in the page's Resource Timing"
      : undefined,
  };
}

export function snapshot(vm) {
  metrics.download = downloadSummary();
  if (vm) {
    try {
      const s = vm.stats();
      metrics.vmStats = { uptimeMs: Math.round(s.uptimeMs), cpus: s.cpus, compileMs: Math.round(s.compileMs), block: s.block, jit: { compiled: s.jit?.compiled, bytes: s.jit?.bytes }, vsock: s.vsock };
      metrics.memory.configuredMiB = vm.memoryMiB;
    } catch (e) {
      metrics.vmStats = { error: String(e) };
    }
  }
  return metrics;
}
