import { inspectDocument, editDocument } from "./document-formats.ts";

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
const input = { name: request.name, revision: request.revision, digest: request.digest,
  bytes: Buffer.from(request.contentBase64, "base64") };

function locateChange() {
  const { structure, capabilities } = inspectDocument(input);
  const { oldText, newText, sheet, cell, slide } = request;
  if (typeof oldText !== "string" || !oldText || typeof newText !== "string" || oldText === newText)
    throw Error("请提供不同的原文和改文");
  const excel = capabilities.format === "xlsx", deck = capabilities.format === "pptx";
  if ((!excel && (sheet !== undefined || cell !== undefined)) || (!deck && slide !== undefined))
    throw Error("指定的位置与文件类型不符");
  const matches = [];
  function visit(object) {
    const isCell = excel && object.kind === "cell";
    const source = isCell ? object.value : object.text;
    if (typeof source === "string" && !object.formula && (!cell || object.address === cell.toUpperCase()) &&
        object.editable?.includes(isCell ? "set_cell" : "replace_text")) {
      const start = source.indexOf(oldText);
      if (start >= 0) {
        if (source.indexOf(oldText, start + 1) !== -1 || matches.length) throw Error("原文出现多次，请指定更具体的原文或位置");
        matches.push(isCell ? { type: "set_cell", anchor: object.anchor,
          value: source.slice(0, start) + newText + source.slice(start + oldText.length) }
          : { type: "replace_text", anchor: object.anchor, start, end: start + oldText.length, expectedText: oldText, text: newText });
      }
    }
    for (const child of object.children ?? []) visit(child);
    for (const row of object.rows ?? []) for (const child of row) visit(child);
  }
  structure.objects.forEach((object, i) => {
    if ((sheet && object.name !== sheet) || (slide && i + 1 !== slide)) return;
    visit(object);
  });
  if (!matches.length) throw Error("在指定范围没有唯一匹配的可编辑原文");
  editDocument({ ...input, changes: matches });
  return { expectedDigest: input.digest, changes: matches };
}

function appendRows() {
  const { structure, capabilities } = inspectDocument(input);
  const sheet = structure.objects.find(object => object.kind === "sheet" && object.name === request.sheet);
  if (capabilities.format !== "xlsx" || !sheet?.editable?.includes("set_cell"))
    throw Error("目标工作表不存在或受到保护");
  const rows = request.rows;
  if (!Array.isArray(rows) || rows.length === 0 || rows.some(row =>
    !Array.isArray(row) || row.length === 0 || row.every(value => value == null || value === "")) ||
    rows.reduce((count, row) => count + row.length, 0) > 100) throw Error("每次可追加1至100个单元格，每行至少包含一个值");
  let last = 0;
  function includeAddress(address) {
    const match = /([1-9][0-9]*)$/.exec(address);
    if (!match) throw Error("工作表地址无效");
    last = Math.max(last, Number(match[1]));
  }
  for (const cell of sheet.children ?? []) {
    if (cell.formula || (cell.value != null && cell.value !== "")) includeAddress(cell.address);
  }
  for (const merged of sheet.merges ?? []) last = Math.max(last, merged.endRow);
  for (const table of sheet.tables ?? []) includeAddress(table.range);
  if (last + rows.length > 1048576) throw Error("追加记录超过工作表最大行数");
  const changes = [];
  for (const [rowIndex, row] of rows.entries()) {
    for (const [index, value] of row.entries()) {
      let column = "";
      for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
        column = String.fromCharCode(65 + (n - 1) % 26) + column;
      }
      changes.push({ type: "set_cell", anchor: sheet.anchor, address: column + (last + rowIndex + 1), value });
    }
  }
  return { changes };
}

try { process.stdout.write(JSON.stringify(request.action === "append_rows" ? appendRows() : locateChange())); }
catch (error) { process.stderr.write(String(error.message ?? error)); process.exitCode = 1; }
