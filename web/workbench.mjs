import sqliteInit from "./sqlite.mjs";
import { indexDocuments } from "./search.mjs";
import { archiveCitationReport, confirmedCitation, createCitationVerifier, readCitationArchive } from "./citations.mjs";

const el = id => document.getElementById(id);
const form = el("search-form");
const query = el("query");
const scope = el("scope");
const controls = [el("examples"), el("files"), el("folder")];
const currentControls = [el("verify-example"), el("current-files"), el("current-folder")];
const searchControls = [query, scope, el("find")];
const verifyStatus = el("verify-status");
const status = el("index-status");
const resultStatus = el("search-status");
const results = el("results");
const kib = 1024;

let sqlite;
let casefold;
let samples;
let index, indexedDocuments, indexedRoot, verifier, verifiedRoot, citationReport;
let saved, recheckFiles, latestRecheck, rechecking = false;
const recheckControls = ["saved-report", "recheck-files", "recheck-folder", "recheck-example"].map(el);
let searchGeneration = 0;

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

async function search() {
  const generation = ++searchGeneration;
  results.replaceChildren();
  citationReport = null;
  el("download-check").hidden = true;
  if (!index) return;
  try {
    const only = Boolean(verifier && el("verified-only").checked);
    const value = query.value, selectedScope = scope.value;
    const matches = index.search(value, only ? 50 : 10, selectedScope);
    const checked = verifier ? await verifier(matches, { scope: selectedScope }) : matches;
    if (generation !== searchGeneration) return;
    const seen = new Set(), hits = [];
    for (const [i, entry] of checked.entries()) {
      const hit = { ...entry, rank: i + 1 };
      if (only) {
        const check = hit.source_check;
        if (!confirmedCitation(check)) continue;
        const location = check.locations[0].id;
        if (seen.has(location)) continue;
        seen.add(location);
      }
      hits.push(hit);
      if (hits.length === 10) break;
    }
    for (const hit of hits) {
      const item = document.createElement("li");
      item.className = "hit";
      const lineRange = hit.start_line === hit.end_line ? hit.start_line : hit.start_line + "–" + hit.end_line;
      item.append(
        labelElement("h3", "", hit.heading),
        labelElement("p", "citation", hit.path + " · 第 " + lineRange + " 行"),
        labelElement("p", "excerpt", hit.passage),
      );
      if (hit.source_check) renderCheck(item, hit.source_check);
      results.append(item);
    }
    if (verifier) {
      citationReport = { query:value, scope:selectedScope || null, verified_only:only, scanned:checked.length, hits };
      el("download-check").hidden = false;
    }
    let statusText = hits.length ? "顯示 " + hits.length + " 筆相關段落。" :
      only ? "已掃描範圍內沒有可確認的引用。" : "沒有符合的段落。";
    if (only && matches.length === 50 && hits.length < 10) statusText += " 搜尋只核對前 50 筆命中。";
    message(resultStatus, statusText);
  } catch (error) {
    if (generation === searchGeneration) message(resultStatus, error.message, true);
  }
}

function renderCheck(item, check) {
  const { status, locations, matches } = check;
  const label = {
    current:"原行號吻合", moved:"已移行", renamed:"檔案已改名或移動",
    ambiguous:"多個候選位置", changed:"原文或標題已修改", missing:"現行檔案找不到",
  }[status];
  const summary = "引用核對 · " + label + (status === "ambiguous" ? " · " + matches + " 個候選" : "");
  item.append(labelElement("p", "source-check", summary));
  if (!locations.length) return;
  const list = document.createElement("ul");
  list.className = "check-locations";
  for (const location of locations) {
    const path = location.path ?? location.id.slice(0, location.id.lastIndexOf("#L"));
    const range = location.start_line === location.end_line ? location.start_line : location.start_line + "–" + location.end_line;
    list.append(labelElement("li", "", path + " · 第 " + range + " 行"));
  }
  item.append(list);
}


function setDocuments(documents, sourceName, root = "") {
  const nextIndex = indexDocuments(sqlite, documents, casefold);
  index?.close();
  index = nextIndex;
  indexedDocuments = documents;
  indexedRoot = root;
  setCurrent(null);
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

function setCurrent(documents, root = "") {
  verifiedRoot = root;
  verifier = documents ? createCitationVerifier(indexedDocuments, documents, { indexedRoot, currentRoot:root }) : null;
  el("clear-current").hidden = !verifier;
  el("verified-only").disabled = !verifier;
  if (!verifier) el("verified-only").checked = false;
  message(verifyStatus, verifier ? "已載入 " + documents.length + " 個現行文件" : "尚未載入現行文件");
}

async function readMarkdown(files) {
  const markdown = files.filter(file => /\.(md|markdown)$/iu.test(file.name));
  if (!markdown.length) throw Error("請選擇至少一個 .md 或 .markdown 文件。");
  if (markdown.length > 40 || markdown.some(file => file.size > 512 * kib) ||
      markdown.reduce((total, file) => total + file.size, 0) > 2048 * kib) {
    throw Error("每次最多 40 個文件，單檔上限 512 KiB，合計上限 2 MiB。");
  }
  const decoder = new TextDecoder("utf-8", { fatal:true });
  const documents = [];
  for (const file of markdown) {
    const path = file.webkitRelativePath || file.name;
    const bytes = await file.arrayBuffer();
    let source;
    try {
      source = decoder.decode(bytes);
    } catch {
      throw Error(path + " 無法以 UTF-8 開啟。");
    }
    documents.push({ path, source, bytes });
  }
  const root = markdown[0].webkitRelativePath ? markdown[0].webkitRelativePath.split("/")[0] : "";
  return { documents, root };
}

async function importFiles(input, current = false) {
  const target = current ? verifyStatus : status;
  const files = [...input.files];
  input.value = "";
  if (!files.length) return;
  for (const control of [...controls, ...currentControls]) control.disabled = true;
  try {
    const { documents, root } = await readMarkdown(files);
    if (current) {
      setCurrent(documents, root);
      search();
    } else setDocuments(documents, "本機手冊", root);
  } catch (error) {
    message(target, error.message, true);
  } finally {
    for (const control of [...controls, ...currentControls]) control.disabled = false;
  }
}

form.addEventListener("submit", event => {
  event.preventDefault();
  search();
});
scope.addEventListener("change", search);
el("verified-only").addEventListener("change", search);
for (const control of currentControls.slice(1)) control.addEventListener("change", () => importFiles(control, true));
el("clear-current").addEventListener("click", () => { setCurrent(null); search(); });
currentControls[0].addEventListener("click", () => {
  query.value = "付款重送 payment retry";
  setDocuments(samples, "範例手冊");
  setCurrent(samples.map(file => file.path === "checkout.md" ? { ...file, source:"\n\n\n" + file.source } :
    file.path === "pipeline.md" ? { ...file, path:"pipeline-current.md" } : file));
  search();
});
function saveJson(report, name) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2) + "\n"], { type:"application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
el("download-check").addEventListener("click", async () => {
  if (!citationReport) return;
  try {
    const archive = await archiveCitationReport(citationReport, verifier, verifiedRoot);
    saveJson(archive, "handbook-citation-check.json");
  } catch (error) {
    message(resultStatus, error.message, true);
  }
});

async function recheck() {
  el("recheck-results").replaceChildren();
  el("download-recheck").hidden = true;
  latestRecheck = null;
  const descriptions = [saved ? "報告含 " + saved.hits.length + " 筆已確認引用" : "尚未載入報告",
    recheckFiles ? "新版含 " + recheckFiles.documents.length + " 個文件" : "尚未載入新版文件"];
  el("recheck-inputs").textContent = descriptions.join(" · ");
  message(el("recheck-status"), "");
  if (!saved || !recheckFiles) return;
  const verify = createCitationVerifier([], recheckFiles.documents, {
    indexedRoot:saved.indexedRoot, currentRoot:saved.versioned ? recheckFiles.root : "", sourceDigests:saved.sourceDigests,
  });
  const hits = await verify(saved.hits);
  const items = hits.map(hit => {
    const item = labelElement("li", "hit", "");
    const range = hit.start_line === hit.end_line ? hit.start_line : hit.start_line + "–" + hit.end_line;
    item.append(labelElement("h3", "", hit.heading), labelElement("p", "citation", "上次位置 · " + hit.path + " · 第 " + range + " 行"),
      labelElement("p", "excerpt", hit.passage));
    renderCheck(item, hit.source_check);
    return item;
  });
  latestRecheck = await archiveCitationReport({ hits }, verify, recheckFiles.root);
  el("recheck-results").replaceChildren(...items);
  const confirmed = hits.filter(hit => confirmedCitation(hit.source_check)).length;
  message(el("recheck-status"), "已複核 " + hits.length + " 筆 · " + confirmed + " 筆已確認");
  el("download-recheck").hidden = false;
}

async function withRecheck(work) {
  if (rechecking) return;
  rechecking = true;
  for (const control of recheckControls) control.disabled = true;
  try {
    await work();
    await recheck();
  } catch (error) {
    message(el("recheck-status"), error.message, true);
  } finally {
    rechecking = false;
    for (const control of recheckControls) control.disabled = control.id === "recheck-example" && !samples;
  }
}

el("saved-report").addEventListener("change", event => {
  const input = event.currentTarget;
  const [file] = input.files;
  input.value = "";
  if (!file) return;
  withRecheck(async () => {
    if (file.size > 16 * 1024 * kib) throw Error("引用報告上限為 16 MiB。");
    let report;
    try { report = JSON.parse(await file.text()); }
    catch { throw Error("引用核對 JSON 格式有誤。"); }
    saved = readCitationArchive(report);
  });
});
for (const input of recheckControls.slice(1, 3)) {
  input.addEventListener("change", () => {
    const files = [...input.files];
    input.value = "";
    if (files.length) withRecheck(async () => { recheckFiles = await readMarkdown(files); });
  });
}
el("download-recheck").addEventListener("click", () => {
  if (latestRecheck) saveJson(latestRecheck, "handbook-citation-recheck.json");
});
el("recheck-example").addEventListener("click", () => withRecheck(async () => {
  const previous = samples.map(file => file.path === "pipeline.md" ? { ...file, path:"pipeline-current.md" } : file);
  const priorIndex = indexDocuments(sqlite, samples, casefold);
  try {
    const prior = createCitationVerifier(samples, previous);
    const hits = await prior(priorIndex.search("付款重送 payment retry", 2));
    saved = readCitationArchive(await archiveCitationReport({ hits }, prior, ""));
  } finally {
    priorIndex.close();
  }
  recheckFiles = { root:"", documents:previous.map(file => file.path === "pipeline-current.md" ?
    { ...file, path:"pipeline-latest.md" } : file.path === "checkout.md" ? { ...file, source:"\n\n\n" + file.source } : file) };
}));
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
  for (const control of [...controls, ...currentControls]) control.disabled = false;
  el("recheck-example").disabled = false;
  if (new URLSearchParams(location.search).get("mode") === "recheck") {
    el("recheck-example").click();
    el("recheck").scrollIntoView();
  }
} catch (error) {
  message(status, "無法啟動搜尋。" + error.message, true);
}