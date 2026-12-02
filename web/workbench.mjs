import sqliteInit from "./sqlite.mjs";
import { indexDocuments } from "./search.mjs";

const el = id => document.getElementById(id);
const form = el("search-form");
const query = el("query");
const scope = el("scope");
const controls = [el("examples"), el("files"), el("folder")];
const searchControls = [query, scope, el("find")];
const status = el("index-status");
const resultStatus = el("search-status");
const results = el("results");
const kib = 1024;

let sqlite;
let casefold;
let samples;
let index;

function message(target, text, error = false) {
  target.textContent = text;
  target.dataset.error = String(error);
}

async function readJson(path) {
  const response = await fetch(new URL(path, import.meta.url));
  if (!response.ok) throw new Error("無法載入搜尋資源（HTTP " + response.status + "）。");
  return response.json();
}

function labelElement(tag, className, text) {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

function search() {
  results.replaceChildren();
  if (!index) return;
  try {
    const hits = index.search(query.value, 10, scope.value);
    for (const hit of hits) {
      const item = document.createElement("li");
      item.className = "hit";
      const lineRange = hit.start_line === hit.end_line ? hit.start_line : hit.start_line + "–" + hit.end_line;
      item.append(
        labelElement("h3", "", hit.heading),
        labelElement("p", "citation", hit.path + " · 第 " + lineRange + " 行"),
        labelElement("p", "excerpt", hit.passage),
      );
      results.append(item);
    }
    message(resultStatus, hits.length ? "顯示 " + hits.length + " 筆相關段落。" : "沒有符合的段落。");
  } catch (error) {
    message(resultStatus, error.message, true);
  }
}

function setDocuments(documents, sourceName) {
  const nextIndex = indexDocuments(sqlite, documents, casefold);
  index?.close();
  index = nextIndex;
  const paths = documents.map(({ path }) => path);
  const scopes = new Set();
  for (const path of paths) {
    const segments = path.split("/");
    for (let end = 1; end <= segments.length; end += 1) {
      scopes.add(segments.slice(0, end).join("/"));
    }
  }
  scope.replaceChildren(new Option("全部文件", ""), ...[...scopes].sort().map(path => new Option(path, path)));
  el("paths").replaceChildren(...paths.sort().map(path => labelElement("li", "", path)));
  el("file-list").hidden = false;
  for (const control of searchControls) control.disabled = false;
  message(status, sourceName + " · " + paths.length + " 個文件 · " + index.count + " 個段落");
  search();
}

async function importFiles(input) {
  const files = [...input.files].filter(file => /\.(md|markdown)$/iu.test(file.name));
  input.value = "";
  if (!files.length) {
    message(status, "請選擇至少一個 .md 或 .markdown 文件。", true);
    return;
  }
  if (files.length > 40 || files.some(file => file.size > 512 * kib) ||
      files.reduce((total, file) => total + file.size, 0) > 2048 * kib) {
    message(status, "每次最多 40 個文件，單檔上限 512 KiB，合計上限 2 MiB。", true);
    return;
  }
  for (const control of controls) control.disabled = true;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const documents = [];
    for (const file of files) {
      const path = file.webkitRelativePath || file.name;
      const bytes = await file.arrayBuffer();
      let source;
      try {
        source = decoder.decode(bytes);
      } catch {
        throw new Error(path + " 無法以 UTF-8 開啟。");
      }
      documents.push({ path, source });
    }
    setDocuments(documents, "本機手冊");
  } catch (error) {
    message(status, error.message, true);
  } finally {
    for (const control of controls) control.disabled = false;
  }
}

form.addEventListener("submit", event => {
  event.preventDefault();
  search();
});
scope.addEventListener("change", search);
controls[0].addEventListener("click", () => {
  query.value = "付款重送 payment retry";
  setDocuments(samples, "範例手冊");
});
for (const input of controls.slice(1)) input.addEventListener("change", () => importFiles(input));

try {
  [sqlite, casefold, samples] = await Promise.all([
    sqliteInit({ locateFile: file => new URL(file, import.meta.url).href }),
    readJson("./casefold.json"),
    readJson("./examples.json"),
  ]);
  setDocuments(samples, "範例手冊");
  for (const control of controls) control.disabled = false;
} catch (error) {
  message(status, "無法啟動搜尋。" + error.message, true);
}