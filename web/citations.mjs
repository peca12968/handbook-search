import { passages } from "./search.mjs";

const stem = path => path.split("/").at(-1).replace(/(?<=.)\.[^.]+$/u, "");
const at = (path, start_line, end_line) => ({ id: path + "#L" + start_line, start_line, end_line });
const result = (status, locations = []) => ({ status, matches: locations.length, locations: locations.slice(0, 50) });
const within = (path, scope) => !scope || path === scope || path.startsWith(scope + "/");
const relative = (path, root) => root && path.startsWith(root + "/") ? path.slice(root.length + 1) : path;

function byPath(documents, root) {
  const found = new Map();
  for (const document of documents) {
    const key = relative(document.path, root);
    if (found.has(key)) throw new Error("同一份手冊含有重複路徑。");
    found.set(key, document);
  }
  return found;
}

export function createCitationVerifier(indexed, current, { indexedRoot = "", currentRoot = "", sourceDigests = new Map() } = {}) {
  const oldFiles = byPath(indexed, indexedRoot);
  const newFiles = byPath(current, currentRoot);
  const parsed = new Map(), digests = new WeakMap(), scopes = new Map();

  function sections(file) {
    if (!parsed.has(file)) parsed.set(file, passages(file.source, stem(file.path)));
    return parsed.get(file);
  }

  function digest(file) {
    if (!digests.has(file)) {
      const bytes = file.bytes ?? new TextEncoder().encode(file.source);
      const task = crypto.subtle.digest("SHA-256", bytes).then(hash => Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join(""));
      digests.set(file, task);
    }
    return digests.get(file);
  }

  function candidates(scope) {
    if (!scopes.has(scope)) {
      const work = (async () => {
        const entries = [...newFiles.entries()].filter(([path]) => within(path, scope))
          .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
        const hashes = await Promise.all(entries.map(([, file]) => digest(file)));
        const matches = new Map();
        for (const [index, [, file]] of entries.entries()) {
          const hash = hashes[index];
          if (!matches.has(hash)) matches.set(hash, []);
          matches.get(hash).push(file.path);
        }
        return matches;
      })();
      scopes.set(scope, work);
    }
    return scopes.get(scope);
  }

  async function check(hit, scope, followRenames) {
    const key = relative(hit.path, indexedRoot);
    const file = newFiles.get(key);
    if (file) {
      const matched = sections(file).filter(row => row.heading === hit.heading && row.passage === hit.passage);
      const original = matched.find(row => row.start_line === hit.start_line && row.end_line === hit.end_line);
      if (original) return result("current", [at(file.path, original.start_line, original.end_line)]);
      return result(matched.length === 0 ? "changed" : matched.length === 1 ? "moved" : "ambiguous",
        matched.map(row => at(file.path, row.start_line, row.end_line)));
    }
    const old = oldFiles.get(key);
    const savedHash = sourceDigests.get(key);
    if (!followRenames || (!old && !savedHash)) return result("missing");
    const [hash, matched] = await Promise.all([
      old ? digest(old) : savedHash,
      candidates(scope === indexedRoot ? "" : relative(scope, indexedRoot)),
    ]);
    let paths = matched.get(hash) ?? [];
    if (!old) {
      paths = paths.filter(path => {
        const file = newFiles.get(relative(path, currentRoot));
        return passages(file.source, stem(hit.path)).some(row => row.heading === hit.heading && row.passage === hit.passage &&
          row.start_line === hit.start_line && row.end_line === hit.end_line);
      });
    }
    return result(paths.length === 0 ? "missing" : paths.length === 1 ? "renamed" : "ambiguous",
      paths.map(path => ({ ...at(path, hit.start_line, hit.end_line), path })));
  }

  const verify = async (hits, { scope = "", followRenames = true } = {}) => Promise.all(hits.map(async hit => ({
    ...hit, source_check: await check(hit, scope, followRenames),
  })));
  verify.digestFor = path => {
    const file = newFiles.get(relative(path, currentRoot));
    return file ? digest(file) : null;
  };
  verify.headingFor = location => {
    const file = newFiles.get(relative(locationPath(location), currentRoot));
    return file ? sections(file).find(row => row.start_line === location.start_line && row.end_line === location.end_line)?.heading : undefined;
  };
  return verify;
}

export const confirmedCitation = check => ["current", "moved", "renamed"].includes(check?.status);

function locationPath(location) {
  return location.path ?? location.id.slice(0, location.id.lastIndexOf("#L"));
}

export async function archiveCitationReport(report, verify, currentRoot) {
  const locations = report.hits.filter(hit => confirmedCitation(hit.source_check)).map(hit => hit.source_check.locations[0]);
  const paths = new Set(locations.map(locationPath));
  const digests = await Promise.all([...paths].map(async path => [path, await verify.digestFor(path)]));
  return { ...report, schema_version:1, current_root:currentRoot,
    current_digests:Object.fromEntries(digests.filter(([, hash]) => hash)),
    current_headings:Object.fromEntries(locations.map(location => [location.id, verify.headingFor(location)])
      .filter(([, heading]) => heading !== undefined)) };
}

function safePath(path) {
  return typeof path === "string" && path.split("/").every(part =>
    part && part !== "." && part !== ".." && !/[\\\u0000-\u001f\u007f]/u.test(part));
}

export function readCitationArchive(report) {
  if (!report || typeof report !== "object" || Array.isArray(report) ||
      !Array.isArray(report.hits) || report.hits.length > 10 ||
      (report.schema_version !== undefined && report.schema_version !== 1)) {
    throw Error("請載入本工具下載的引用核對 JSON。");
  }
  const versioned = report.schema_version === 1;
  const root = versioned ? report.current_root : "";
  if (root !== "" && (!safePath(root) || root.includes("/"))) throw Error("報告的資料夾路徑無法辨識。");
  const digests = new Map(), hits = [];
  for (const hit of report.hits) {
    const check = hit?.source_check;
    if (!confirmedCitation(check)) continue;
    const location = Array.isArray(check.locations) && check.locations.length === 1 ? check.locations[0] : null;
    if (typeof hit.heading !== "string" || typeof hit.passage !== "string" || !hit.passage.trim() ||
        check.matches !== 1 || typeof location?.id !== "string" ||
        !Number.isSafeInteger(location.start_line) || !Number.isSafeInteger(location.end_line) ||
        location.start_line < 1 || location.end_line < location.start_line) throw Error("報告有不完整的已確認引用。");
    const path = locationPath(location);
    if (!safePath(path) || location.id !== path + "#L" + location.start_line || (root && !path.startsWith(root + "/"))) {
      throw Error("報告中的引用路徑或行號無效。");
    }
    const hash = versioned && report.current_digests && Object.hasOwn(report.current_digests, path)
      ? report.current_digests[path] : null;
    if (hash !== null && (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash))) throw Error("報告內的檔案摘要格式有誤。");
    if (hash) digests.set(relative(path, root), hash);
    const heading = versioned && report.current_headings && Object.hasOwn(report.current_headings, location.id)
      ? report.current_headings[location.id] : hit.heading;
    if (typeof heading !== "string") throw Error("報告內的引用標題格式有誤。");
    hits.push({ id:location.id, path, start_line:location.start_line, end_line:location.end_line, heading, passage:hit.passage });
  }
  if (!hits.length) throw Error("此報告沒有可複核的已確認引用。");
  return { hits, indexedRoot:root, sourceDigests:digests, versioned };
}
