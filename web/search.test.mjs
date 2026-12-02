import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import sqliteInit from "@sqlite.org/sqlite-wasm";
import { indexDocuments, passages, terms } from "./search.mjs";

const sqlite = await sqliteInit();
const load = async path => JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));
const casefold = await load("./dist/casefold.json");
const documents = await load("./dist/examples.json");
const queries = (await load("../examples/queries.json")).map(item => [item.query, null]);
queries.push(["付款重送 payment retry", "pipeline.md"], ["same request key", "archive"], ["ｓａｍｅ Straße Σ𠀀", null]);

test("real browser SQLite build matches Python ranked passages and original line ranges", () => {
  const code = [
    "import json, sqlite3, sys", "from pathlib import Path", "import handbook",
    "db=sqlite3.connect(':memory:')", "handbook.build(db, Path('examples/handbook'))",
    "print(json.dumps([handbook.search(db, q, 10, within=s) for q,s in json.load(sys.stdin)]))",
  ].join("\n");
  const python = spawnSync(process.env.PYTHON || "python", ["-B", "-X", "utf8", "-c", code], {
    cwd: fileURLToPath(new URL("../", import.meta.url)), input: JSON.stringify(queries), encoding: "utf8",
  });
  assert.equal(python.status, 0, python.error?.message ?? python.stderr);
  const index = indexDocuments(sqlite, documents, casefold);
  try {
    assert.deepEqual(queries.map(([query, scope]) => index.search(query, 10, scope ?? "")), JSON.parse(python.stdout));
  } finally {
    index.close();
  }
});

test("CJK pairs, Unicode casefold, BOM, fences, and nested file scopes", () => {
  assert.deepEqual(terms("Ａ Straße ὈΔΥΣΣΕΎΣ 退款 𠀀甲", casefold), ["a", "strasse", "ὀδυσσεύσ", "退款", "𠀀甲"]);
  const source = "\uFEFF# 退款流程\r\n\r\n退款只能執行一次。\r\n下一行\r\n\u0060\u0060\u0060js\r\nhidden\r\n\u0060\u0060\u0060\r\n";
  assert.deepEqual(passages(source, "guide"), [{ heading: "退款流程", start_line: 3, end_line: 4, passage: "退款只能執行一次。\n下一行" }]);
  const docs = ["ops/guide.md", "ops-old/guide.md", "ops/escalation.md"].map(path => ({ path, source }));
  const index = indexDocuments(sqlite, docs, casefold);
  try {
    assert.equal(index.count, 3);
    assert.deepEqual(index.search("退款", 10, "ops").map(row => row.id), ["ops/escalation.md#L3", "ops/guide.md#L3"]);
    assert.equal(index.search("退款", 1, "ops").length, 1);
    assert.equal(index.search("hidden").length, 0);
    assert.throws(() => index.search('"!?"'), /1 至 64/u);
    assert.throws(() => index.search("退款", 10, "../ops"), /相對路徑/u);
    assert.throws(() => indexDocuments(sqlite, [docs[0], docs[0]], casefold), /檔名重複/u);
  } finally {
    index.close();
  }
});