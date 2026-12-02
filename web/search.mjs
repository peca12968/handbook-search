const han = /([\u3400-\u4dbf\u4e00-\u9fff\u{20000}-\u{2fa1f}]+)/u;
const word = /[\p{L}\p{N}]+/gu;
const heading = /^ {0,3}#{1,6}\s+(.+?)\s*$/u;
const fence = /^ {0,3}(\x60{3,}|~{3,})(.*)$/u;
const linebreak = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/u;

export function terms(text, casefold, forIndex = false) {
  const normalized = Array.from(text.normalize("NFKC"), character => (
    casefold[character] ?? character.toLowerCase()
  )).join("");
  const result = [];
  for (const [index, chunk] of normalized.split(han).entries()) {
    if (index % 2 === 0) {
      for (const term of chunk.match(word) ?? []) result.push(term);
      continue;
    }
    const characters = Array.from(chunk);
    if (forIndex || characters.length === 1) {
      for (const character of characters) result.push(character);
    }
    for (let offset = 1; offset < characters.length; offset += 1) {
      result.push(characters[offset - 1] + characters[offset]);
    }
  }
  return result;
}

export function passages(source, fallback) {
  let title = fallback;
  let openFence;
  let block = [];
  let start;
  const result = [];
  for (const [index, line] of [...source.replace(/^\uFEFF/u, "").split(linebreak), ""].entries()) {
    const marker = line.match(fence);
    if (openFence) {
      if (marker?.[1].startsWith(openFence) && !marker[2].trim()) openFence = undefined;
      continue;
    }
    const nextHeading = line.match(heading);
    const number = index + 1;
    if (nextHeading || marker || !line.trim()) {
      if (block.length) {
        result.push({ heading: title, start_line: start, end_line: number - 1, passage: block.join("\n") });
        block = [];
      }
      if (nextHeading) title = nextHeading[1];
      if (marker) openFence = marker[1];
    } else {
      if (!block.length) start = number;
      block.push(line);
    }
  }
  return result;
}

export function indexDocuments(sqlite, documents, casefold) {
  const paths = new Set(documents.map(({ path }) => path));
  if (paths.size !== documents.length) throw new Error("檔名重複。請使用資料夾匯入以保留路徑。");
  const db = new sqlite.oo1.DB();
  let count = 0;
  try {
    db.exec("CREATE VIRTUAL TABLE handbook_passages USING fts5(title_terms, body_terms, path UNINDEXED, heading UNINDEXED, start_line UNINDEXED, end_line UNINDEXED, passage UNINDEXED)");
    const insert = db.prepare("INSERT INTO handbook_passages VALUES (?,?,?,?,?,?,?)");
    try {
      db.transaction(() => {
        for (const { path, source } of documents) {
          const fallback = path.split("/").at(-1).replace(/(?<=.)\.[^.]+$/u, "");
          for (const row of passages(source, fallback)) {
            insert.bind([
              terms(row.heading, casefold, true).join(" "),
              terms(row.passage, casefold, true).join(" "),
              path, row.heading, row.start_line, row.end_line, row.passage,
            ]).step();
            insert.reset(true);
            count += 1;
          }
        }
      });
    } finally {
      insert.finalize();
    }
  } catch (error) {
    db.close();
    throw error;
  }
  return {
    count,
    close: () => db.close(),
    search(query, limit = 10, scope = "") {
      const words = [...new Set(terms(query, casefold))];
      if (words.length < 1 || words.length > 64) throw new Error("請輸入 1 至 64 個不同的搜尋詞。");
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("結果數必須介於 1 至 50 筆。");
      if (scope && (/[\\\0]/u.test(scope) || scope.split("/").some(part => ["", ".", ".."].includes(part)))) {
        throw new Error("請用 / 分隔相對路徑，例如 ops 或 ops/guide.md。");
      }
      const expression = words.map(term => '"' + term + '"').join(" OR ");
      const scopeClause = scope ? "AND (path = ? OR instr(path, ? || '/') = 1)" : "";
      const bindings = scope ? [expression, scope, scope, limit] : [expression, limit];
      return db.selectObjects(
        "SELECT path, heading, start_line, end_line, passage FROM handbook_passages " +
        "WHERE handbook_passages MATCH ? " + scopeClause +
        " ORDER BY bm25(handbook_passages, 3, 1), path, start_line LIMIT ?",
        bindings,
      ).map(row => ({ id: row.path + "#L" + row.start_line, ...row }));
    },
  };
}