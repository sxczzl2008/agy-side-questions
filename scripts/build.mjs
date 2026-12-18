import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = resolve(root, "dist");
const serverPath = resolve(root, "src/server.mjs");

const [template, script, style] = await Promise.all([
  readFile(resolve(root, "ui/index.html"), "utf8"),
  build({
    entryPoints: [resolve(root, "ui/app.mjs")],
    bundle: true,
    format: "esm",
    target: "es2022",
    minify: true,
    legalComments: "inline",
    supported: { "inline-script": true },
    write: false,
  }),
  build({
    entryPoints: [resolve(root, "ui/styles.css")],
    loader: { ".css": "css" },
    bundle: true,
    minify: true,
    supported: { "inline-style": true },
    write: false,
  }),
]);

const css = style.outputFiles[0].text.replace(/<\/style/gi, "\\3c /style");
const js = script.outputFiles[0].text.replace(/<\/(script)/gi, "<\\/$1");
const html = template.replace(/<!-- APP_(STYLES|SCRIPT) -->/g, (_, marker) =>
  marker === "STYLES" ? `<style>${css}</style>` : `<script type="module">${js}</script>`,
);
const bytes = Buffer.byteLength(html);
if (bytes >= 10 * 1024 * 1024) throw new Error(`dist/app.html exceeds the MCP App size limit (${bytes} B)`);
await mkdir(dist, { recursive: true });
await writeFile(resolve(dist, "app.html"), html, "utf8");
console.log(`Built dist/app.html (${bytes} B)`);

let serverPresent = true;
try {
  await access(serverPath);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  serverPresent = false;
  console.log("src/server.mjs is not present yet. Built the UI only.");
}
if (serverPresent) {
  await build({
    entryPoints: [serverPath],
    outfile: resolve(dist, "server.mjs"),
    platform: "node",
    format: "esm",
    target: "node22.5",
    bundle: true,
    packages: "bundle",
    external: ["node:*"],
    banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
  });
  console.log("Built dist/server.mjs");
}
