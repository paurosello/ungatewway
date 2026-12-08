#!/usr/bin/env node
// Populate web/public/ with the files the page needs: the SDK's browser entry
// and the kernel from node_modules and the playground image from image/out.
// The copied files are build output and need not be committed.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const pub = join(here, "public");
const nm = join(root, "node_modules");

const pkg = JSON.parse(readFileSync(join(nm, "unkernel", "package.json"), "utf8"));

function copy(src, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
  console.log(`  ${dest.slice(root.length + 1)}  (${statSync(dest).size} bytes)`);
}

// 1. The SDK's browser entry and what it imports (statically or dynamically).
//    Not copied: node.mjs, cli*.mjs, _chunks/node.mjs (Node only) and the
//    guest GL/Vulkan renderers (virgl.*, kwvk-naga.wasm), fetched only with gl/vk.
console.log(`unkernel ${pkg.version}`);
const sdk = join(nm, "unkernel", "dist");
const sdkOut = join(pub, "unkernel");
rmSync(sdkOut, { recursive: true, force: true });
for (const f of [
  "web.mjs",
  "unkernel.wasm",
  "_chunks/core.mjs",
  "_chunks/client.mjs",
  "_chunks/rolldown-runtime.mjs",
  "_chunks/vk-host.mjs",
  "_chunks/vk-shader.mjs",
]) {
  copy(join(sdk, f), join(sdkOut, f));
}

// 2. The playground image built by image/build.mjs, checked against its manifest.
const imageOut = join(root, "image", "out");
if (!existsSync(join(imageOut, "manifest.json"))) {
  throw new Error("image/out/manifest.json is missing: run `npm run image` first");
}
const manifest = JSON.parse(readFileSync(join(imageOut, "manifest.json"), "utf8"));
rmSync(join(pub, "distros"), { recursive: true, force: true });
for (const a of manifest.artifacts) {
  const src = join(imageOut, a.file);
  const got = createHash("sha256").update(readFileSync(src)).digest("hex");
  if (got !== a.sha256) throw new Error(`${a.file} sha256 ${got} != ${a.sha256} from the manifest`);
  copy(src, join(pub, "distros", a.file));
}
console.log("done");
