import { access, cp, lstat, mkdir, readdir, realpath, rm, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== "--target" || !args[1] || args[1].startsWith("--"))) {
  throw new Error("Usage: node scripts/install.mjs [--target <dir>]");
}
const target = resolve(args[1] ?? join(homedir(), ".gemini", "config", "plugins", "agy-side-questions"));
const distribution = ["app.html", "server.mjs"];
const entries = ["plugin.json", "mcp_config.json", "assets", "skills", ...distribution.map(name => join("dist", name))];
const within = (parent, child) => {
  const path = relative(parent, child);
  return path && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
};

await Promise.all(entries.map(entry => access(join(root, entry))));
async function existingEntry(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

const targetInfo = await existingEntry(target);
if (targetInfo?.isSymbolicLink()) throw new Error(`Refusing to install through a link: ${target}`);
await mkdir(target, { recursive: true });
const installRoot = await realpath(target);
if (!relative(installRoot, root) || within(installRoot, root)) throw new Error(`Invalid plugin install target: ${target}`);

const targetDist = join(installRoot, "dist");
for (const name of ["dist", "assets", "skills", "plugin.json", "mcp_config.json", ...distribution.map(file => join("dist", file))]) {
  const path = join(installRoot, name);
  const info = await existingEntry(path);
  if (info?.isSymbolicLink()) throw new Error(`Refusing to write through a link: ${path}`);
}

await mkdir(targetDist, { recursive: true });
for (const entry of entries) {
  await cp(join(root, entry), join(installRoot, entry), { recursive: true, force: true });
}
for (const name of await readdir(targetDist)) {
  if (distribution.includes(name)) continue;
  const stalePath = resolve(targetDist, name);
  if (!within(targetDist, stalePath)) throw new Error(`Invalid distribution entry: ${stalePath}`);
  if ((await lstat(stalePath)).isSymbolicLink()) {
    await unlink(stalePath);
  } else {
    const resolved = await realpath(stalePath);
    if (!within(targetDist, resolved)) throw new Error("Invalid distribution entry: " + resolved);
    await rm(resolved, { recursive: true, force: true });
  }
}
console.log(`Installed agy-side-questions in ${installRoot}`);

