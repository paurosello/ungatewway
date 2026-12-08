// A tiny static file server with HTTP Range support (206, open-ended and
// suffix ranges, HEAD, ETag, CORS), standing in for GitHub Pages in tests.
// It counts the bytes it sends, so a caller can measure what a boot fetches.
//   node image/serve.mjs [DIR] [PORT]     (defaults: image/out, 8090)
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function serve(dir, port = 0, { log = false } = {}) {
  const stats = { requests: 0, bytes: 0, log: [] };
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/^\/+/, "");
    const file = path.join(dir, name);
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-headers", "range");
    res.setHeader("access-control-expose-headers", "content-range, content-length, etag, accept-ranges");
    if (req.method === "OPTIONS") return res.writeHead(204).end();
    let st;
    if (!file.startsWith(dir + path.sep) || !(st = fs.statSync(file, { throwIfNoEntry: false }))?.isFile()) {
      return res.writeHead(404).end();
    }
    const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    res.setHeader("accept-ranges", "bytes");
    res.setHeader("etag", etag);
    res.setHeader("content-type", "application/octet-stream");
    let start = 0, end = st.size - 1, status = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
    if (m) {
      if (m[1] === "") { start = Math.max(0, st.size - Number(m[2])); }
      else { start = Number(m[1]); if (m[2] !== "") end = Math.min(end, Number(m[2])); }
      if (start > end || start >= st.size) {
        res.setHeader("content-range", `bytes */${st.size}`);
        return res.writeHead(416).end();
      }
      status = 206;
      res.setHeader("content-range", `bytes ${start}-${end}/${st.size}`);
    }
    const len = end - start + 1;
    res.setHeader("content-length", len);
    res.writeHead(status);
    stats.requests++;
    const entry = { method: req.method, file: name, range: req.headers.range || null, status, bytes: req.method === "HEAD" ? 0 : len };
    stats.log.push(entry);
    if (log) console.log(JSON.stringify(entry));
    if (req.method === "HEAD") return res.end();
    stats.bytes += len;
    fs.createReadStream(file, { start, end }).pipe(res);
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => {
    resolve({ server, stats, url: `http://127.0.0.1:${server.address().port}/`, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) });
  }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), "out"));
  const s = await serve(dir, Number(process.argv[3] || 8090), { log: true });
  console.log(`serving ${dir} at ${s.url}`);
}
