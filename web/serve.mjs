#!/usr/bin/env node
// Zero-dependency static server for web/public, close to what GitHub Pages does:
// plain files, HTTP Range, ETag, no compression and, by default, no COOP/COEP.
//
//   PORT=8787        listen port (127.0.0.1 only; HOST overrides)
//   BASE=/repo/      serve under a path prefix, as GitHub Pages does for a project site
//   COI=1            add COOP/COEP (cross-origin isolation), only to compare
//   QUIET=1          no per-request log lines
//   TLS_KEY, TLS_CERT  PEM files: serve https, as GitHub Pages does (the smoke test's HOSTED=1)
//
// Each request logs one line: "<status> <method> <path> <body bytes sent>", which
// the smoke test sums to check the page's own download numbers.
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { createReadStream, readFileSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("./public/", import.meta.url));
const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 8787);
const COI = /^(1|true|yes)$/i.test(process.env.COI || "");
const QUIET = /^(1|true|yes)$/i.test(process.env.QUIET || "");
let BASE = process.env.BASE || "/";
if (!BASE.startsWith("/")) BASE = "/" + BASE;
if (!BASE.endsWith("/")) BASE += "/";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

function send(res, status, headers, body) {
  res.writeHead(status, headers);
  res.end(body);
  return body ? Buffer.byteLength(body) : 0;
}

const TLS = process.env.TLS_KEY && process.env.TLS_CERT
  ? { key: readFileSync(process.env.TLS_KEY), cert: readFileSync(process.env.TLS_CERT) }
  : null;

const handler = (req, res) => {
  let sent = 0;
  const log = () => {
    if (!QUIET) console.log(`${res.statusCode} ${req.method} ${req.url} ${sent}`);
  };
  res.on("finish", log);
  res.on("close", () => { if (!res.writableFinished && !QUIET) console.log(`${res.statusCode} ${req.method} ${req.url} ${sent} aborted`); });

  const common = { "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" };
  if (COI) {
    common["Cross-Origin-Opener-Policy"] = "same-origin";
    common["Cross-Origin-Embedder-Policy"] = "require-corp";
    common["Cross-Origin-Resource-Policy"] = "same-origin";
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    sent = send(res, 405, { ...common, Allow: "GET, HEAD" }, "method not allowed\n");
    return;
  }
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, "http://x").pathname);
  } catch {
    sent = send(res, 400, common, "bad request\n");
    return;
  }
  // The prefix without its trailing slash redirects, as GitHub Pages does, so relative URLs resolve.
  if (BASE !== "/" && pathname === BASE.slice(0, -1)) {
    sent = send(res, 301, { ...common, Location: BASE }, "");
    return;
  }
  if (!pathname.startsWith(BASE)) {
    sent = send(res, 404, { ...common, "Content-Type": "text/plain" }, `not under ${BASE}\n`);
    return;
  }
  let rel = pathname.slice(BASE.length);
  if (rel === "" || rel.endsWith("/")) rel += "index.html";
  const file = normalize(join(ROOT, rel));
  if (!file.startsWith(ROOT) || rel.split("/").includes("..")) {
    sent = send(res, 403, common, "forbidden\n");
    return;
  }
  let st;
  try {
    st = statSync(file);
    if (st.isDirectory()) {
      sent = send(res, 301, { ...common, Location: pathname + "/" }, "");
      return;
    }
  } catch {
    sent = send(res, 404, { ...common, "Content-Type": "text/plain" }, "not found\n");
    return;
  }
  const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const headers = {
    ...common,
    "Content-Type": MIME[extname(file).toLowerCase()] || "application/octet-stream",
    "Accept-Ranges": "bytes",
    ETag: etag,
    "Last-Modified": st.mtime.toUTCString(),
  };
  if (req.headers["if-none-match"] === etag) {
    sent = send(res, 304, headers, "");
    return;
  }
  let start = 0;
  let end = st.size - 1;
  let status = 200;
  const range = req.headers.range;
  const ifRange = req.headers["if-range"];
  if (range && (!ifRange || ifRange === etag)) {
    // One range (the first one if several are asked for).
    const m = /^bytes=(\d*)-(\d*)/.exec(range);
    if (!m || (m[1] === "" && m[2] === "")) {
      sent = send(res, 416, { ...headers, "Content-Range": `bytes */${st.size}` }, "");
      return;
    }
    if (m[1] === "") {
      start = Math.max(0, st.size - Number(m[2]));
    } else {
      start = Number(m[1]);
      if (m[2] !== "") end = Math.min(end, Number(m[2]));
    }
    if (start >= st.size || start > end) {
      sent = send(res, 416, { ...headers, "Content-Range": `bytes */${st.size}` }, "");
      return;
    }
    status = 206;
    headers["Content-Range"] = `bytes ${start}-${end}/${st.size}`;
  }
  headers["Content-Length"] = String(end - start + 1);
  res.writeHead(status, headers);
  if (req.method === "HEAD" || st.size === 0) {
    res.end();
    return;
  }
  const stream = createReadStream(file, { start, end });
  stream.on("data", (chunk) => { sent += chunk.length; });
  stream.on("error", () => res.destroy());
  stream.pipe(res);
};

const server = TLS ? createTlsServer(TLS, handler) : createServer(handler);
server.listen(PORT, HOST, () => {
  const { port } = server.address();
  console.log(`serving ${ROOT} at ${TLS ? "https" : "http"}://${HOST}:${port}${BASE} (COOP/COEP ${COI ? "on" : "off"})`);
});
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { server.close(() => process.exit(0)); server.closeAllConnections(); });
