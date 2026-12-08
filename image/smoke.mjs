// Offline proof: boot image/out as image/out/manifest.json says, over HTTP
// Range from a local static server, with no network device, start the stack,
// call agentgateway, and measure time and memory.
//   node image/smoke.mjs                 full run at the manifest's memoryMiB
//   node image/smoke.mjs --mem 512       the same at another guest memory size
//   node image/smoke.mjs --sweep         full run, then child runs at 512 and 256 MiB
// Exit code 0 only if every check passed.
import { createKernel } from "unkernel";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "./serve.mjs";

const IMAGE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(IMAGE, "out");
const manifest = JSON.parse(fs.readFileSync(path.join(OUT, "manifest.json"), "utf8"));
const argv = process.argv.slice(2);
const memArg = argv.indexOf("--mem");
const memoryMiB = memArg >= 0 ? Number(argv[memArg + 1]) : manifest.memoryMiB;
const sweep = argv.includes("--sweep");

const checks = [];
const check = (name, ok, detail = "") => {
  checks.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
};
const ms = (t) => `${Date.now() - t} ms`;
const kib = (n) => `${(n / 1024).toFixed(0)} KiB`;

const http = await serve(OUT, 0);
let fetched = 0;
const phase = (name) => {
  const d = http.stats.bytes - fetched;
  fetched = http.stats.bytes;
  console.log(`   [http] ${name}: ${kib(d)} fetched (total ${kib(fetched)}, ${http.stats.requests} requests)`);
};

// The distro spec exactly as the manifest gives it, with the URL resolved
// against this server (as a page resolves it against its own URL).
const spec = { ...manifest.attach.browser.distro, url: new URL(manifest.attach.browser.distro.url, http.url).href };
console.log(`boot: distro ${JSON.stringify(spec)}, memoryMiB ${memoryMiB}, no net`);
let t = Date.now();
const vm = await createKernel({ distro: spec, memoryMiB, log: () => {} });
const sh = (cmd, opts = {}) => vm.exec("sh", ["-c", cmd], { user: "root", signal: AbortSignal.timeout(opts.timeoutMs ?? 120000), ...opts });
const ready = await sh("cat /usr/lib/kw-distro; ip -o link 2>/dev/null | grep -c eth0 || true");
const bootMs = Date.now() - t;
console.log(`booted in ${bootMs} ms (first exec answered); distro=${ready.stdout.split("\n")[0]}`);
check("booted the playground image (not the base-shell fallback)", ready.stdout.startsWith(manifest.name));
check("no network device in guest", ready.stdout.trim().endsWith("0"), `eth0 count ${ready.stdout.trim().split("\n").pop()}`);
phase("boot");

let failed = false;
try {
  // --- start the stack ---------------------------------------------------
  t = Date.now();
  const start = () => vm.exec(manifest.start.command, manifest.start.args, { user: manifest.start.user, signal: AbortSignal.timeout(manifest.start.timeoutMs) });
  const st = await start();
  const startMs = Date.now() - t;
  check("start.sh exits 0", st.exitCode === 0, `${startMs} ms\n${(st.stdout + st.stderr).trimEnd()}`);
  if (st.exitCode !== 0) console.log((await sh("tail -n 30 /tmp/playground/*.log")).stdout);
  phase("start.sh");
  t = Date.now();
  const again = await start();
  check("start.sh is idempotent (second run exits 0)", again.exitCode === 0, `${ms(t)}\n${(again.stdout + again.stderr).trimEnd()}`);

  // --- agentgateway through vm.fetch ---------------------------------------
  const body = (stream) => JSON.stringify({ model: manifest.model, stream, messages: [{ role: "user", content: "Say hello" }] });
  t = Date.now();
  const r1 = await vm.fetch(`http://localhost:${manifest.ports.agentgateway}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: body(false) });
  const j1 = await r1.json().catch(() => ({}));
  const reply = j1.choices?.[0]?.message?.content ?? "";
  check("agentgateway non-streaming", r1.status === 200 && reply.length > 0, `${r1.status} in ${ms(t)}: ${JSON.stringify(reply)}`);
  t = Date.now();
  const r2 = await vm.fetch(`http://localhost:${manifest.ports.agentgateway}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: body(true) });
  const sse = await r2.text();
  const deltas = sse.split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content ?? "").join("");
  check("agentgateway streaming (SSE)", r2.status === 200 && /data: \[DONE\]/.test(sse) && deltas.length > 0,
    `${r2.status} ${r2.headers.get("content-type")} in ${ms(t)}: ${JSON.stringify(deltas)}`);
  phase("vm.fetch x2");

  // --- agentgateway's request log --------------------------------------------
  const agwLog = "/tmp/playground/agentgateway.log";
  const n = Number((await sh(`grep -c 'chat/completions' ${agwLog} || true`)).stdout.trim());
  check("agentgateway log shows both requests", n >= 2, `${agwLog}: ${n} chat/completions lines`);
  console.log((await sh(`tail -n 2 ${agwLog}`)).stdout.trimEnd().split("\n").map((l) => `   | ${l.slice(0, 400)}`).join("\n"));

  // --- memory -------------------------------------------------------------
  const mem = await sh("free -m; echo; for p in /proc/[0-9]*; do r=$(sed -n 's/^VmRSS:[[:space:]]*//p' $p/status 2>/dev/null); [ -n \"$r\" ] && printf '%8s  %s\\n' \"$r\" \"$(tr '\\0' ' ' < $p/cmdline | cut -c1-70)\"; done | sort -rn | head -8");
  console.log(`memory with the stack running:\n${mem.stdout.trimEnd().split("\n").map((l) => `   ${l}`).join("\n")}`);
  console.log(`timings: boot to first exec ${bootMs} ms, start.sh ${startMs} ms`);
} catch (e) {
  failed = true;
  console.log(`FAIL exception: ${e?.stack ?? e}`);
}

vm.write("poweroff\n");
const timer = setTimeout(() => vm.stop?.(), 10000);
await vm.exited;
clearTimeout(timer);
console.log(`http: ${http.stats.requests} requests, ${kib(http.stats.bytes)} of ${kib(manifest.artifacts[0].size)} fetched`);
await http.close();

const ok = !failed && checks.length > 0 && checks.every((c) => c.ok);
console.log(`${ok ? "OK" : "FAILED"} at memoryMiB ${memoryMiB}: ${checks.filter((c) => c.ok).length}/${checks.length} checks passed`);

if (sweep) {
  for (const m of [512, 256]) {
    console.log(`\n===== --mem ${m} =====`);
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--mem", String(m)], { stdio: "inherit" });
    console.log(`===== --mem ${m}: exit ${r.status} =====`);
  }
}
process.exit(ok ? 0 : 1);
