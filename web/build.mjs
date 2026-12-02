import { spawnSync } from "node:child_process";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const vendor = dirname(require.resolve("@sqlite.org/sqlite-wasm/package.json"));
const out = new URL("./dist/", import.meta.url);
const examples = new URL("../examples/handbook/", import.meta.url);
await mkdir(out, { recursive: true });
for (const file of ["index.html", "style.css", "workbench.mjs", "search.mjs", "citations.mjs"]) {
  await copyFile(new URL(file, import.meta.url), new URL(file, out));
}
await copyFile(join(vendor, "dist", "index.mjs"), new URL("sqlite.mjs", out));
await copyFile(join(vendor, "dist", "sqlite3.wasm"), new URL("sqlite3.wasm", out));
await copyFile(new URL("sqlite-wasm-license.txt", import.meta.url), new URL("sqlite-wasm-license.txt", out));

const documents = [];
for (const path of (await readdir(examples)).filter(name => name.endsWith(".md")).sort()) {
  documents.push({ path, source: await readFile(new URL(path, examples), "utf8") });
}
await writeFile(new URL("examples.json", out), JSON.stringify(documents) + "\n");

const fold = spawnSync(process.env.PYTHON || "python", ["-B", "-X", "utf8", "-c",
  "import json; print(json.dumps({c:c.casefold() for c in map(chr, range(0x110000)) if c.lower()!=c.casefold()}))",
], { encoding: "utf8" });
if (fold.error || fold.status !== 0) throw fold.error ?? new Error(fold.stderr);
await writeFile(new URL("casefold.json", out), fold.stdout);