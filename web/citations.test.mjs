import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { archiveCitationReport, createCitationVerifier, readCitationArchive } from "./citations.mjs";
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

test("archived verification follows the confirmed citation through a renamed root and another rename", async () => {
  const old = text("archive/ops/refund.md", "Refunds require a second reviewer.\n");
  const first = { ...old, path: "first/ops/guide.md" };
  const original = { path: old.path, ...passages(old.source, "refund")[0] };
  const prior = createCitationVerifier([old], [first], {indexedRoot:"archive", currentRoot:"first"});
  const initial = await archiveCitationReport({hits:await prior([original])}, prior, "first");
  assert.equal(initial.current_headings["first/ops/guide.md#L1"], "guide");

  const {hits, indexedRoot, sourceDigests} = readCitationArchive(JSON.parse(JSON.stringify(initial)));
  assert.equal(hits[0].path, first.path);
  const next = { ...first, path: "next/ops/next-guide.md" };
  const recheck = createCitationVerifier([], [next], {indexedRoot, currentRoot:"next", sourceDigests});
  const checked = await recheck(hits);
  assert.equal(checked[0].source_check.status, "renamed");
  assert.equal(checked[0].source_check.locations[0].path, next.path);
  assert.equal((await recheck([{ ...hits[0], passage:"Forged content." }]))[0].source_check.status, "missing");

  const another = readCitationArchive(await archiveCitationReport({hits:checked}, recheck, "next"));
  const final = createCitationVerifier([], [{ ...next, path:"latest/ops/next-guide.md", source:"\n" + next.source }],
    {indexedRoot:another.indexedRoot, currentRoot:"latest", sourceDigests:another.sourceDigests});
  assert.deepEqual((await final(another.hits))[0].source_check, {
    status:"moved",matches:1,locations:[{id:"latest/ops/next-guide.md#L2",start_line:2,end_line:2}],
  });
});

test("legacy reports recheck by path and invalid or unconfirmed evidence is rejected", async () => {
  const old = text("check.md"), prior = createCitationVerifier([old], [old]);
  const legacy = {hits:await prior([hit(old)])};
  const imported = readCitationArchive(legacy);
  const check = createCitationVerifier([], [text(old.path, "\n" + old.source)]);
  assert.equal((await check(imported.hits))[0].source_check.status, "moved");
  const renamed = createCitationVerifier([], [text("renamed.md")]);
  assert.equal((await renamed(imported.hits))[0].source_check.status, "missing");
  assert.throws(() => readCitationArchive({hits:[], schema_version:2}), /引用核對 JSON/);
  assert.throws(() => readCitationArchive({hits:[{...legacy.hits[0],source_check:{status:"missing"}}]}), /沒有可複核/);
  const unsafe = structuredClone(legacy);
  unsafe.hits[0].source_check.locations[0].id = "../check.md#L3";
  assert.throws(() => readCitationArchive(unsafe), /引用路徑或行號無效/);
});
