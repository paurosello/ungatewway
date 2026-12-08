// Build the playground distro image: image/out/playground.erofs + manifest.json.
//
// A custom unkernel distro (an erofs file system labelled kwroot) made from the
// released alpine.erofs plus Alpine's nodejs, the agentgateway binary and
// the repo's guest/ tree at /opt/playground. It is built inside an unkernel
// guest (the host has no mkfs.erofs; erofs-utils is compiled there once with
// zstd), with the network on for apk and the source download only.
// Usage: node image/build.mjs
//
// Env: PLAYGROUND_GUEST_DIR (default <repo>/guest), EROFS_COMPRESS (default
// zstd,level=15), EROFS_PCLUSTER (default 131072), EXTRA_APK (default
// "curl": for start.sh, whose `command -v curl` otherwise finds the stock
// image's apk-on-demand shim, which fails offline), BUILD_MEM_MIB (default 2048), BUILD_CPUS (default 4, SMP build guest).
import { createKernel, fetchDistro, nodeFs, loadKernelModule, bundledKernelUrl, bundledBoot, createImageFromKwsparse } from "unkernel";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const IMAGE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(IMAGE);
const WORK = path.join(IMAGE, ".work");
const OUT = path.join(IMAGE, "out");
const GUEST = path.resolve(process.env.PLAYGROUND_GUEST_DIR || path.join(ROOT, "guest"));
const AGW_VERSION = "v1.8.1";
const AGW_SHA256 = "c80655859647440468679f93644503860ac232016ebda57364db57cfc22c4a5e";
const AGW = path.join(WORK, "dl", `agentgateway-${AGW_VERSION}-linux-arm64`);
const COMPRESS = process.env.EROFS_COMPRESS || "zstd,level=15";
const MEM = Number(process.env.BUILD_MEM_MIB || 2048);
const PCLUSTER = Number(process.env.EROFS_PCLUSTER || 131072);
const EXTRA_APK = process.env.EXTRA_APK ?? "curl";
const CPUS = Number(process.env.BUILD_CPUS || 4);
const IMAGE_FILE = "playground.erofs";
const DISTRO_NAME = "playground";
// The guest memory the manifest asks for: smoke.mjs passed at 1024, 512 and
// 256 MiB (measured when the image still had the pi coding agent).
const MEMORY_MIB = 512;

const t0 = Date.now();
const timings = {};
const step = async (name, fn) => {
  const t = Date.now();
  console.log(`== ${name}`);
  const r = await fn();
  timings[name] = Date.now() - t;
  console.log(`   ${name}: ${((Date.now() - t) / 1000).toFixed(1)} s`);
  return r;
};
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", ...opts });
const mib = (n) => `${(n / 1048576).toFixed(1)} MiB`;
const sha256 = (f) => createHash("sha256").update(fs.readFileSync(f)).digest("hex");

// --- inputs ---------------------------------------------------------------
for (const f of ["start.sh", "mockllm/server.mjs", "agentgateway/config.yaml"]) {
  if (!fs.existsSync(path.join(GUEST, f))) {
    console.error(`build: ${GUEST}/${f} is missing (set PLAYGROUND_GUEST_DIR to a complete guest tree)`);
    process.exit(2);
  }
}

const IN = path.join(WORK, "in");
const XFER = path.join(WORK, "xfer");
fs.rmSync(IN, { recursive: true, force: true });
fs.rmSync(XFER, { recursive: true, force: true });
fs.mkdirSync(IN, { recursive: true });
fs.mkdirSync(XFER, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });

// The agentgateway release binary (static musl aarch64), pinned by checksum.
await step(`agentgateway ${AGW_VERSION} binary`, async () => {
  fs.mkdirSync(path.dirname(AGW), { recursive: true });
  if (!fs.existsSync(AGW)) {
    const r = await fetch(`https://github.com/agentgateway/agentgateway/releases/download/${AGW_VERSION}/agentgateway-linux-arm64`);
    if (!r.ok) throw new Error(`agentgateway download: HTTP ${r.status}`);
    fs.writeFileSync(AGW, Buffer.from(await r.arrayBuffer()));
  } else console.log("   cached");
  if (sha256(AGW) !== AGW_SHA256) { fs.rmSync(AGW); throw new Error("agentgateway binary checksum mismatch"); }
});

// mkfs.erofs with zstd. Alpine's erofs-utils has only lz4/lz4hc/deflate, and
// this kernel cannot read lz4 clusters whose output spans pages (its flat
// vmalloc cannot vmap them: "failed to decompress (lz4) -ENOMEM") and has no
// deflate, so the image needs zstd, as the released images use. Built once in
// the guest from the source unkernel pins, cached in .work/tools.
const EROFS_VERSION = "1.9.4";
const EROFS_SHA256 = "7d135aa2550326a5acf20f53c518aea5a8900015ce50700044e40f818c31dd80";
const TOOLS = path.join(WORK, "tools");
await step("erofs-utils source", async () => {
  fs.mkdirSync(path.join(WORK, "dl"), { recursive: true });
  fs.mkdirSync(TOOLS, { recursive: true });
  const tgz = path.join(WORK, "dl", `erofs-utils-${EROFS_VERSION}.tar.gz`);
  if (!fs.existsSync(tgz)) {
    const r = await fetch(`https://git.kernel.org/pub/scm/linux/kernel/git/xiang/erofs-utils.git/snapshot/erofs-utils-${EROFS_VERSION}.tar.gz`);
    if (!r.ok) throw new Error(`erofs-utils download: HTTP ${r.status}`);
    fs.writeFileSync(tgz, Buffer.from(await r.arrayBuffer()));
  }
  if (sha256(tgz) !== EROFS_SHA256) { fs.rmSync(tgz); throw new Error("erofs-utils checksum mismatch"); }
  fs.copyFileSync(tgz, path.join(IN, "erofs-utils.tar.gz"));
  console.log(fs.existsSync(path.join(TOOLS, "mkfs.erofs")) ? "   mkfs.erofs cached" : "   mkfs.erofs will be compiled in the guest");
});
await step("pack inputs", () => {
  // Files owned by root, no host metadata: bsdtar on macOS, GNU tar on Linux (CI).
  const tarOpts = process.platform === "darwin"
    ? ["--no-xattrs", "--no-mac-metadata", "--no-acls", "--uid", "0", "--gid", "0"]
    : ["--owner=0", "--group=0", "--numeric-owner"];
  const env = { ...process.env, COPYFILE_DISABLE: "1" };
  // guest/ minus dot entries at its top (scratch such as guest/.work).
  const entries = fs.readdirSync(GUEST).filter((e) => !e.startsWith(".")).sort();
  sh("tar", ["-cf", path.join(IN, "guest.tar"), ...tarOpts, "-C", GUEST, ...entries], { env });
  fs.copyFileSync(AGW, path.join(IN, "agentgateway"));
  for (const f of fs.readdirSync(IN)) console.log(`   in/${f}: ${mib(fs.statSync(path.join(IN, f)).size)}`);
});

// --- the guest build --------------------------------------------------------
// Runs as root in a stock Alpine guest with a scratch data disk at /data.
const GUEST_SCRIPT = `set -eu
S=/data/stage
log() { echo "[guest $(date +%T)] $*"; }
log "tools: zstd/lz4/uuid libraries"
grep -q community /etc/apk/repositories || sed -n 's|/main$|/community|p' /etc/apk/repositories >> /etc/apk/repositories
apk update -q
apk add -q zstd-libs lz4-libs libuuid
if [ ! -x /mnt/tools/mkfs.erofs ]; then
  log "tools: compiling erofs-utils ${EROFS_VERSION} with zstd"
  apk add -q build-base autoconf automake libtool pkgconf zstd-dev lz4-dev util-linux-dev
  rm -rf /data/erofs-src && mkdir -p /data/erofs-src
  tar -xzf /mnt/in/erofs-utils.tar.gz -C /data/erofs-src
  cd /data/erofs-src/erofs-utils-${EROFS_VERSION}
  ./autogen.sh >/dev/null 2>&1
  ./configure -q --with-libzstd --enable-lz4 --disable-fuse >/dev/null
  make -s -j1 >/dev/null
  cp mkfs/mkfs.erofs fsck/fsck.erofs /mnt/tools/
  cd /
  log "tools: compiled"
fi
cp /mnt/tools/mkfs.erofs /mnt/tools/fsck.erofs /usr/local/bin/
chmod 755 /usr/local/bin/mkfs.erofs /usr/local/bin/fsck.erofs
mkfs.erofs --help 2>&1 | grep -q zstd || { echo "mkfs.erofs has no zstd" >&2; exit 1; }
rm -rf "$S" /data/out.erofs
mkdir -p "$S"
log "stage: stock alpine lower"
cp -a /run/kw-lower/kw/distro/. "$S/"
log "stage: apk add nodejs ${EXTRA_APK} (into the stage; main + community, the stage keeps its own repositories file)"
apk add -q --root "$S" --repositories-file /etc/apk/repositories --no-cache nodejs ${EXTRA_APK}
for p in nodejs ${EXTRA_APK}; do
  awk -v p="$p" '$0 == "P:" p { f = 1 } f && /^V:/ { print p "-" substr($0, 3); exit }' "$S/lib/apk/db/installed"
done > /data/nodejs.version
rm -rf "$S/var/cache/apk/"*
log "stage: /opt/playground"
mkdir -p "$S/opt/playground/bin"
tar -xf /mnt/in/guest.tar -C "$S/opt/playground" --no-same-owner
cp /mnt/in/agentgateway "$S/opt/playground/bin/agentgateway"
chmod 755 "$S/opt/playground/bin/agentgateway"
chown -R 0:0 "$S/opt/playground"
# Writable by the user too: agentgateway may write config.session.key next to its config.
chown -R 1000:1000 "$S/opt/playground/agentgateway"
[ -f "$S/opt/playground/start.sh" ] && chmod 755 "$S/opt/playground/start.sh"
log "stage: home for user"
mkdir -p "$S/home/user"
chown -R 1000:1000 "$S/home/user"
echo ${DISTRO_NAME} > "$S/usr/lib/kw-distro"
log "stage: done, $(du -sm "$S" | cut -f1) MiB"
du -sm "$S/usr/bin/node" "$S/usr/lib" "$S/opt/playground/bin" 2>/dev/null || true
log "mkfs.erofs -z${COMPRESS}"
mkfs.erofs -d1 --workers=$(nproc) -L kwroot -z${COMPRESS} -C${PCLUSTER} -Efragments -T0 -U 6b77706c-6179-4772-8f75-6e6400000001 /data/out.erofs "$S"
fsck.erofs /data/out.erofs >/dev/null
log "image: $(stat -c %s /data/out.erofs) bytes"
cp /data/out.erofs /mnt/xfer/${IMAGE_FILE}
cp /data/nodejs.version /mnt/xfer/
sync
log "copied out"
`;

const SCRATCH = path.join(WORK, "scratch.img");
await step("guest build (stock alpine + scratch data disk, network for apk)", async () => {
  fs.writeFileSync(path.join(IN, "build.sh"), GUEST_SCRIPT);
  fs.rmSync(SCRATCH, { force: true });
  const mod = await loadKernelModule(bundledKernelUrl);
  await createImageFromKwsparse(SCRATCH, bundledBoot(mod).datadisk);
  const vm = await createKernel({
    worker: CPUS > 1, cpus: CPUS,
    distro: await fetchDistro("alpine"),
    memoryMiB: MEM,
    net: { kind: "net", backend: { kind: "direct" } },
    disks: [{ kind: "file", path: SCRATCH }],
    mounts: { "/mnt/in": nodeFs(IN), "/mnt/xfer": nodeFs(XFER), "/mnt/tools": nodeFs(TOOLS) },
  });
  try {
    const p = await vm.spawn("sh", ["/mnt/in/build.sh"], { user: "root", pty: false });
    const pipe = (s, w) => s.pipeTo(new WritableStream({ write: (b) => w.write(b) }));
    await Promise.all([pipe(p.stdout, process.stdout), pipe(p.stderr, process.stderr)]);
    const end = await p.ended;
    if (end.type !== "exit" || end.code !== 0) throw new Error(`guest build failed: ${JSON.stringify(end)}`);
  } finally {
    vm.write("poweroff\n");
    const timer = setTimeout(() => vm.stop?.(), 10000);
    await vm.exited;
    clearTimeout(timer);
  }
  fs.rmSync(SCRATCH, { force: true });
});

// --- outputs ----------------------------------------------------------------
const img = path.join(OUT, IMAGE_FILE);
fs.renameSync(path.join(XFER, IMAGE_FILE), img);
const size = fs.statSync(img).size;
const pkgVersions = fs.readFileSync(path.join(XFER, "nodejs.version"), "utf8").trim().split("\n");
const nodeVersion = pkgVersions.join(", ");
const manifest = {
  name: DISTRO_NAME,
  built: new Date().toISOString(),
  artifacts: [
    { file: IMAGE_FILE, role: "distro", fs: "erofs", label: "kwroot", compression: COMPRESS, pcluster: PCLUSTER, size, sha256: sha256(img) },
  ],
  attach: {
    note: "The image is createKernel's distro, by URL (relative to the page), served with Range support. No data disk, no extra disks, no net.",
    browser: { distro: { kind: "http", url: IMAGE_FILE } },
    node: { distro: { kind: "http", url: `http://HOST/${IMAGE_FILE}` } },
  },
  memoryMiB: MEMORY_MIB,
  start: { command: "sh", args: ["/opt/playground/start.sh"], user: "root", timeoutMs: 120000 },
  logs: "/tmp/playground/{mockllm,agentgateway}.log",
  ports: { agentgateway: 4000, mockllm: 4010 },
  model: "mock-gpt",
  versions: {
    unkernel: "0.3.0-261207-8a09fc1",
    base: "alpine-3.24.4 (release alpine.erofs)",
    apk: pkgVersions,
    agentgateway: AGW_VERSION,
  },
};
fs.writeFileSync(path.join(OUT, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
fs.rmSync(XFER, { recursive: true, force: true });

console.log("\n== result");
console.log(`   ${IMAGE_FILE}: ${size} bytes (${mib(size)}), sha256 ${manifest.artifacts[0].sha256}`);
console.log(`   ${nodeVersion}; agentgateway ${AGW_VERSION} (release binary, ${mib(fs.statSync(AGW).size)})`);
console.log(`   timings: ${Object.entries(timings).map(([k, v]) => `${k.split(" ")[0]}=${(v / 1000).toFixed(1)}s`).join(", ")}; total ${((Date.now() - t0) / 1000).toFixed(1)} s`);
