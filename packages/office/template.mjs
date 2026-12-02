import { DOMParser, XMLSerializer } from "@xmldom/xmldom";
import { unzipSync, zipSync } from "fflate";
import { inspectDocument, editDocument } from "./document-formats.ts";
import { sha256 } from "./generate.mjs";

const word = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const serial = (node) => new XMLSerializer().serializeToString(node);
const children = (el, local) =>
  Array.from(el.childNodes).filter(
    (n) => n.nodeType === 1 && n.namespaceURI === word && n.localName === local,
  );
const all = (el, tag) => Array.from(el.getElementsByTagNameNS(word, tag));
const anchorKey = (a) =>
  JSON.stringify([
    a?.revision,
    a?.digest,
    a?.part,
    a?.objectId,
    a?.expectedValueDigest,
  ]);
function gather(objects, byAnchor) {
  for (const item of objects) {
    byAnchor.set(anchorKey(item.anchor), item);
    gather(item.children ?? [], byAnchor);
    for (const row of item.rows ?? []) gather(row, byAnchor);
  }
}
function coordinate(value) {
  const m = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(value);
  if (!m) throw new Error("预留区域坐标无效 " + value);
  const col = Array.from(m[1]).reduce(
    (n, c) => n * 26 + c.charCodeAt(0) - 64,
    0,
  );
  const row = Number(m[2]);
  if (col > 16384 || row > 1048576) throw new Error("预留区域超出工作表");
  return { col, row };
}
function column(number) {
  let name = "";
  while (number) {
    number--;
    name = String.fromCharCode(65 + (number % 26)) + name;
    number = Math.floor(number / 26);
  }
  return name;
}
function rowsFor(key, rows, columns) {
  if (
    !Array.isArray(rows) ||
    rows.length > 300 ||
    !Array.isArray(columns) ||
    !columns.length ||
    columns.length > 40 ||
    new Set(columns).size !== columns.length
  )
    throw new Error(key + " 明细行或列映射无效");
  for (const [idx, row] of rows.entries()) {
    if (
      !row ||
      typeof row !== "object" ||
      Array.isArray(row) ||
      columns.some((c) => typeof c !== "string" || !Object.hasOwn(row, c)) ||
      Object.keys(row).some((c) => !columns.includes(c))
    )
      throw new Error(key + " 第" + (idx + 1) + "行字段与登记列不一致");
  }
  return rows;
}
function repeatWord(result, repeats) {
  const parts = unzipSync(result),
    part = "word/document.xml";
  const xml = new DOMParser().parseFromString(
    new TextDecoder().decode(parts[part]),
    "application/xml",
  );
  for (const { key, binding, rows } of repeats) {
    const tables = all(xml, "tbl").filter(
      (t) => sha256(serial(t)) === binding.anchor.expectedValueDigest,
    );
    if (tables.length !== 1)
      throw new Error(key + " 明细表目标缺失、重复或已改动");
    const table = tables[0],
      templateRow = children(table, "tr")[binding.sampleRow - 1];
    if (
      !Number.isInteger(binding.sampleRow) ||
      !templateRow ||
      all(templateRow, "tblHeader").some(
        (flag) =>
          !["0", "false", "off"].includes(flag.getAttributeNS(word, "val")),
      ) ||
      all(templateRow, "vMerge").length
    )
      throw new Error(key + " 模板明细行无效");
    const dataCells = children(templateRow, "tc");
    if (dataCells.length !== binding.columns.length)
      throw new Error(key + " 明细列数与模板不一致");
    for (const cell of dataCells) {
      if (
        children(cell, "p").length !== 1 ||
        all(cell, "t").length !== 1 ||
        all(cell, "r").length !== 1 ||
        all(cell, "tbl").length ||
        all(cell, "drawing").length ||
        all(cell, "fldChar").length ||
        all(cell, "bookmarkStart").length ||
        all(cell, "hyperlink").length
      )
        throw new Error(key + " 模板行应仅有单段普通文字和样式");
    }
    for (const row of rows) {
      const clone = templateRow.cloneNode(true);
      for (const [index, cell] of children(clone, "tc").entries()) {
        const value = row[binding.columns[index]];
        if (typeof value !== "string" && typeof value !== "number")
          throw new Error(key + " 明细值必须是文本或数值");
        const text = String(value);
        if (text.length > 2000) throw new Error(key + " 明细值过长");
        const el = all(cell, "t")[0];
        el.textContent = text;
        el.setAttributeNS(
          "http://www.w3.org/XML/1998/namespace",
          "xml:space",
          "preserve",
        );
      }
      for (const el of [
        clone,
        ...Array.from(clone.getElementsByTagName("*")),
      ]) {
        for (const attr of Array.from(el.attributes ?? [])) {
          if (attr.localName === "paraId" || attr.localName === "textId")
            el.removeAttributeNode(attr);
          else if (
            attr.namespaceURI?.includes("/relationships") ||
            attr.localName === "id"
          )
            throw new Error(key + " 明细行有不能重复的对象标识");
        }
      }
      table.insertBefore(clone, templateRow);
    }
    table.removeChild(templateRow);
  }
  parts[part] = new TextEncoder().encode(serial(xml));
  return Buffer.from(zipSync(parts, { level: 6 }));
}
function checkSlideField(slides, key, target, value) {
  const index = slides.findIndex((page) => page.anchor.part === target.anchor.part);
  const slide = slides[index];
  const object = "第 " + (index + 1) + " 页「" + key + "」";
  if (!slide || !slide.children.includes(target) || !target.geometry)
    throw new Error(object + "的页面坐标无法核对");
  const { x, y, width, height, rotation = 0 } = target.geometry;
  const angle = rotation * Math.PI / 180;
  const halfWidth = (Math.abs(width * Math.cos(angle)) + Math.abs(height * Math.sin(angle))) / 2;
  const halfHeight = (Math.abs(width * Math.sin(angle)) + Math.abs(height * Math.cos(angle))) / 2;
  const cx = x + width / 2, cy = y + height / 2;
  if (!(width > 0 && height > 0 && slide.width > 0 && slide.height > 0) ||
      cx - halfWidth < -1 || cy - halfHeight < -1 ||
      cx + halfWidth > slide.width + 1 || cy + halfHeight > slide.height + 1)
    throw new Error(object + "超出页面范围");
  if (typeof value !== "string") return;
  const sizes = (target.paragraphs ?? []).flatMap((p) => p.runs.map((r) => r.size)).filter((size) => size > 0);
  if (!sizes.length) return;
  // 用目标最小字号作宽松的容量预检，实际换行由排版引擎决定。
  const emu = Math.min(...sizes) * 12700;
  const columns = Math.max(1, Math.floor(width / emu));
  const lines = value.split("\n").reduce((total, line) => {
    const units = Array.from(line).reduce((n, ch) => n + (/[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}\p{Script=Hangul}]/u.test(ch) ? 1 : 0.35), 0);
    return total + Math.max(1, Math.ceil(units / columns));
  }, 0);
  if (lines > Math.max(1, Math.ceil(height / emu)))
    throw new Error(object + "文字超过现有文本框容量");
}

export function fillTemplate(input, manifest, values) {
  if (
    manifest?.version !== 1 ||
    manifest.digest !== input.digest ||
    !Array.isArray(manifest.fields) ||
    !manifest.fields.length ||
    manifest.fields.length > 100 ||
    !values ||
    typeof values !== "object" ||
    Array.isArray(values)
  )
    throw new Error("模板版本、摘要或字段定义无效");
  const { structure } = inspectDocument(input),
    objects = new Map();
  gather(structure.objects, objects);
  const fields = new Set(),
    used = new Set(),
    changes = [],
    repeats = [];
  for (const binding of manifest.fields) {
    const { key, kind, anchor } = binding;
    if (typeof key !== "string" || !key || fields.has(key))
      throw new Error("模板字段重复或无名称 " + key);
    fields.add(key);
    if (!Object.hasOwn(values, key)) throw new Error("模板缺字段 " + key);
    const val = values[key],
      id = anchorKey(anchor),
      target = objects.get(id);
    if (!target || used.has(id))
      throw new Error(key + " 对象缺失、重复或版本已变化");
    used.add(id);
    if (structure.format === "pptx" && ["text", "image"].includes(kind))
      checkSlideField(structure.objects, key, target, val);
    if (
      kind === "text" &&
      target.editable.includes("set_text") &&
      typeof val === "string"
    )
      changes.push({ type: "set_text", anchor, text: val });
    else if (
      kind === "image" &&
      target.editable.includes("replace_image") &&
      typeof val?.base64 === "string" &&
      ["image/jpeg", "image/png"].includes(val.contentType)
    )
      changes.push({
        type: "replace_image",
        anchor,
        contentType: val.contentType,
        bytes: Buffer.from(val.base64, "base64"),
      });
    else if (
      kind === "wordRows" &&
      structure.format === "docx" &&
      target.kind === "table"
    )
      repeats.push({ key, binding, rows: rowsFor(key, val, binding.columns) });
    else if (
      kind === "range" &&
      target.kind === "sheet" &&
      target.editable.includes("set_cell")
    ) {
      const rows = rowsFor(key, val, binding.columns),
        start = coordinate(binding.start),
        end = coordinate(binding.end);
      const capacity = end.row - start.row + 1;
      if (capacity < 1 || end.col - start.col + 1 !== binding.columns.length)
        throw new Error(key + " 预留区域与列数不匹配");
      if (rows.length > capacity)
        throw new Error(
          key + " 需要 " + rows.length + " 行，可写 " + capacity + " 行",
        );
      const cells = new Map(
        target.children.map((cell) => [cell.address, cell]),
      );
      for (const [i, row] of rows.entries())
        for (const [j, c] of binding.columns.entries()) {
          const address = column(start.col + j) + (start.row + i),
            existing = cells.get(address);
          if (
            existing &&
            (existing.formula !== undefined ||
              !existing.editable.includes("set_cell"))
          )
            throw new Error(
              key + " " + target.name + "!" + address + " 有公式或受保护",
            );
          const value = row[c];
          if (
            value !== null &&
            !["number", "string", "boolean"].includes(typeof value)
          )
            throw new Error(key + " " + address + " 值类型无效");
          changes.push({ type: "set_cell", anchor, address, value });
        }
    } else throw new Error(key + " 字段类型或目标对象不匹配");
  }
  for (const key of Object.keys(values))
    if (!fields.has(key)) throw new Error("模板未登记字段 " + key);
  if (changes.length > 100) throw new Error("模板填写超过单次 100 个对象上限");
  const result = changes.length
    ? editDocument({ ...input, changes })
    : { bytes: input.bytes };
  const bytes = repeats.length
    ? repeatWord(result.bytes, repeats)
    : result.bytes;
  const digest = sha256(bytes);
  inspectDocument({ ...input, bytes, digest });
  return { bytes, digest, templateDigest: input.digest, fields: [...fields] };
}
