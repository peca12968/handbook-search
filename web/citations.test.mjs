import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createCitationVerifier } from "./citations.mjs";
import { passages } from "./search.mjs";

const source = "# 付款重送\r\n\r\n每張訂單保留唯一的請求鍵。\r\n";
const text = (path, body = source) => ({ path, source: body });
const hit = file => ({ path: file.path, ...passages(file.source, "fallback")[0] });

test("source verification agrees with Python for original lines, edits, missing paths and rename collisions", async () => {
  const old = ["current", "moved", "changed", "duplicate", "missing", "ambiguous", "renamed"].map(
    name => text("ops/" + name + ".md", source.replace("付款重送", name)));
  const [same, moved, changed, duplicate, , ambiguous, renamed] = old;
  const revised = [
    text(same.path, same.source + "\r\n" + same.source),
    text(moved.path, "\r\n" + moved.source),
    text(changed.path, changed.source.replace("唯一", "兩個")),
    text(duplicate.path, "\r\n" + duplicate.source + "\r\n" + duplicate.source),
    text("ops/first.md", ambiguous.source), text("ops/second.md", ambiguous.source),
    text("ops/guide.md", renamed.source), text("ops-old/guide.md", renamed.source),
  ];
  const hits = old.map(hit);
  const options = { scope: "ops" };
  const code = [
    "import hashlib, json, sys, tempfile",
    "from pathlib import Path",
    "from handbook import verify_sources",
    "data = json.load(sys.stdin)",
    "with tempfile.TemporaryDirectory(prefix='handbook-browser-') as directory:",
    "    root = Path(directory)",
    "    for file in data['revised']:",
    "        path = root / file['path']",
    "        path.parent.mkdir(parents=True, exist_ok=True)",
    "        path.write_bytes(file['source'].encode('utf-8'))",
    "    digests = {file['path']: hashlib.sha256(file['source'].encode('utf-8')).digest() for file in data['old']}",
    "    print(json.dumps(verify_sources(data['hits'], root, source_digests=digests, within=data['scope'])))",
  ].join("\n");
  const python = spawnSync(process.env.PYTHON || "python", ["-B", "-X", "utf8", "-c", code], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    input: JSON.stringify({ old, revised, hits, ...options }), encoding: "utf8",
  });
  assert.equal(python.status, 0, python.error?.message ?? python.stderr);
  const verify = createCitationVerifier(old, revised);
  const checked = await verify(hits, options);
  assert.deepEqual(checked.map(row => row.source_check.status),
    ["current", "moved", "changed", "ambiguous", "missing", "ambiguous", "renamed"]);
  assert.deepEqual(checked, JSON.parse(python.stdout));
  assert.equal((await verify([hit(renamed)]))[0].source_check.status, "ambiguous");
  assert.equal((await verify([hit(renamed)], { ...options, followRenames: false }))[0].source_check.status, "missing");
});

test("folder imports reconcile different roots and hash raw BOM and CRLF bytes", async () => {
  const bytes = new TextEncoder().encode("\uFEFF" + source);
  const old = { ...text("archive/ops/refund.md"), bytes };
  const newPath = "release/ops/guide.md";
  const replacement = { ...text(newPath), bytes };
  const options = { indexedRoot: "archive", currentRoot: "release" };
  const verify = createCitationVerifier([old], [replacement], options);
  for (const scope of ["", "archive", "archive/ops"]) {
    const [row] = await verify([hit(old)], { scope });
    assert.deepEqual(row.source_check, {
      status: "renamed", matches: 1, locations: [{ path: newPath, id: newPath + "#L3", start_line: 3, end_line: 3 }],
    });
  }
  const changedBytes = createCitationVerifier([old], [text(newPath)], options);
  assert.equal((await changedBytes([hit(old)]))[0].source_check.status, "missing");
});
