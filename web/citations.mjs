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

export function createCitationVerifier(indexed, current, { indexedRoot = "", currentRoot = "" } = {}) {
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
    if (!followRenames || !old) return result("missing");
    const [hash, matched] = await Promise.all([digest(old), candidates(scope === indexedRoot ? "" : relative(scope, indexedRoot))]);
    const paths = matched.get(hash) ?? [];
    return result(paths.length === 0 ? "missing" : paths.length === 1 ? "renamed" : "ambiguous",
      paths.map(path => ({ ...at(path, hit.start_line, hit.end_line), path })));
  }

  return async (hits, { scope = "", followRenames = true } = {}) => Promise.all(hits.map(async hit => ({
    ...hit, source_check: await check(hit, scope, followRenames),
  })));
}
