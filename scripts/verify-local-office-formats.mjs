import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";
import { delegateManagedScript } from "./managed-verification.mjs";

const delegated = await delegateManagedScript(import.meta.url, { pathArguments: [0] });
if (delegated !== null) process.exit(delegated);
if (!process.argv[2]) throw new Error("请指定测试包随包组件目录");
const sidecar = path.resolve(process.argv[2]);
const office = path.join(sidecar, "office-runtime");
const node = path.join(sidecar, process.platform === "win32" ? "cilai-node.exe" : "cilai-node");
const { unzipSync, strFromU8 } = await import(pathToFileURL(path.join(office, "node_modules/fflate/esm/index.mjs")));
const bytes = file => Buffer.from(file.contentBase64, "base64");
const digest = data => createHash("sha256").update(data).digest("hex");

function call(input, entry = "cli.mjs") {
  const result = spawnSync(node, [entry], {
    cwd: office, input: JSON.stringify(input), encoding: "utf8",
    timeout: 270000, maxBuffer: 50 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return JSON.parse(result.stdout);
}
function original(name, file) {
  assert.equal(digest(bytes(file)), file.digest);
  return { name, revision: 1, digest: file.digest, contentBase64: file.contentBase64 };
}
const work = call({ action: "create", render: true, spec: {
  format: "docx", title: "原件与模板", blocks: [
    { type: "paragraph", text: "客户名称" }, { type: "paragraph", text: "待审核金额" },
  ],
} });
assert.equal(work.rendered.pages, 1);
assert.equal(work.rendered.sourceDigest, work.digest);
const docx = original("原件.docx", work);
const paragraphs = call({ action: "read", ...docx }).objects;
const templateField = paragraphs.find(p => p.text === "客户名称");
const template = call({ action: "template", ...docx, manifest: {
  version: 1, digest: docx.digest, fields: [{ key: "customer", kind: "text", anchor: templateField.anchor }],
}, values: { customer: "验收客户" } });
assert.ok(call({ action: "read", ...original("副本.docx", template) }).objects.some(p => p.text === "验收客户"));
assert.ok(call({ action: "read", ...docx }).objects.some(p => p.text === "客户名称"));
const reviewTarget = paragraphs.find(p => p.text === "待审核金额");
const reviewed = call({ action: "edit", ...docx, reviewAuthor: "词来工作台", changes: [
  { type: "track_text", anchor: reviewTarget.anchor, expectedText: "待审核金额", text: "已审核金额" },
  { type: "add_comment", anchor: templateField.anchor, expectedText: "客户名称", text: "请核对抬头" },
] });
const reviewParts = unzipSync(bytes(reviewed));
assert.match(strFromU8(reviewParts["word/document.xml"]), /w:ins\b/);
assert.match(strFromU8(reviewParts["word/comments.xml"]), /请核对抬头/);

const deck = call({ action: "create", render: true, spec: {
  format: "pptx", title: "演示验收", slides: [
    { title: "进度", paragraphs: ["上半年"], notes: "现场记录" },
    { title: "结果", paragraphs: ["下半年"], notes: "原有备注" },
  ],
} });
assert.equal(deck.rendered.pages, 2);
const pptx = original("演示.pptx", deck);
const slide = call({ action: "read", ...pptx }).objects[1];
const notes = call({ action: "edit", ...pptx, changes: [
  { type: "set_slide_notes", anchor: slide.anchor, expectedText: slide.notes, text: "更新后的备注" },
] });
assert.equal(call({ action: "read", ...original("演示.pptx", notes) }).objects[1].notes, "更新后的备注");

const workbook = call({ action: "create", calculate: true, spec: {
  format: "xlsx", sheets: [{ name: "明细", rows: [["品名", "数量"], ["样本", 2], ["合计", { formula: "SUM(B2:B2)" }]] }],
} });
assert.equal(workbook.calculationState, "verified");
const xlsx = original("明细.xlsx", workbook);
const changes = call({ action: "append_rows", ...xlsx, sheet: "明细", rows: [["零值", 0], ["布尔", false]] }, "office-text-edit.mjs").changes;
const appended = call({ action: "edit", ...xlsx, changes });
const sheet = strFromU8(unzipSync(bytes(appended))["xl/worksheets/sheet1.xml"]);
assert.match(sheet, /<f>SUM\(B2:B2\)<\/f>/);
assert.match(sheet, /r="B4"[^>]*><v>0<\/v>/);
assert.match(sheet, /r="B5"[^>]*t="b"[^>]*><v>0<\/v>/);
const notice = JSON.parse(await readFile(path.join(office, "third-party.json"), "utf8"));
assert.ok(notice.packages.length > 1);
assert.equal(notice.libreOffice.sha256, digest(await readFile(path.join(office, "engine", notice.libreOffice.name))));
console.log(JSON.stringify({ docxPages: work.rendered.pages, pptxPages: deck.rendered.pages,
  wordReview: true, templatePreserved: true, slideNotesSaved: true, xlsxRecalculated: true,
  xlsxAppendedWithoutLosingFormula: true, dependencies: notice.packages.length, originalMediaVerified: true }));
