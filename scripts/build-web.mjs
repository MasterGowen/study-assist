/**
 * scripts/build-web.mjs — F3-2: офлайн-сборка web-клиента (esbuild, без сети).
 *
 * web/src/main.ts (TS, ESM) -> web/dist/assets/main.<hash>.js (bundle);
 * index.html (встроен <script> с хэшем), manifest.webmanifest, sw.js, icons/
 * копируются в web/dist. Сервер раздаёт web/dist (src/api/static.ts).
 */
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "web", "dist");

rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, "assets"), { recursive: true });

await build({
  entryPoints: [join(root, "web", "src", "main.ts")],
  bundle: true,
  minify: true,
  format: "esm",
  target: "es2022",
  outdir: join(dist, "assets"),
  entryNames: "[name]",
  logLevel: "silent",
});

const jsPath = join(dist, "assets", "main.js");
const hash = createHash("sha256").update(readFileSync(jsPath)).digest("hex").slice(0, 10);
const jsName = `main.${hash}.js`;
renameSync(jsPath, join(dist, "assets", jsName));

const html = readFileSync(join(root, "web", "index.html"), "utf8").replace(
  /src="\/assets\/main\.js"/,
  `src="/assets/${jsName}"`,
);
writeFileSync(join(dist, "index.html"), html);

cpSync(join(root, "web", "manifest.webmanifest"), join(dist, "manifest.webmanifest"));
cpSync(join(root, "web", "sw.js"), join(dist, "sw.js"));
cpSync(join(root, "web", "icons"), join(dist, "icons"), { recursive: true });

console.log(`[build-web] web/dist ready (assets/${jsName})`);
