import { layoutNamespaces, layoutElements, layoutParts, layoutContentTypes, layoutRelations, layoutGraphicTypes, layoutFieldTypes } from "./layout-profile.ts";
import {readOfficeChart,type OfficeChart} from './chart.ts';
import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { crc32, inflateSync } from "node:zlib";
import { DOMParser, XMLSerializer, type Document, type Element, type Node } from "@xmldom/xmldom";
import CFB from "cfb";
import { fitPicture } from "./picture-fit.mjs";
import { unzipSync, zipSync } from "fflate";

export const DOCUMENT_ADAPTER_VERSION = "package-dom-v1";
export const DOCUMENT_LIMITS = Object.freeze({ maxFileBytes: 50 * 1024 * 1024, maxExpandedBytes: 128 * 1024 * 1024, maxPartBytes: 16 * 1024 * 1024, maxXmlBytes: 8 * 1024 * 1024, maxEntries: 2048, maxObjects: 50_000, maxDepth: 100, maxChanges: 100, maxTextLength: 1_000_000 });
export type DocumentFormat = "docx" | "pptx" | "xlsx" | "xmind";
export type DocumentInput = { name: string; contentType?: string; bytes: Uint8Array; revision: number; digest: string; useWorkbookCache?: boolean; reviewAuthor?: string };
export type ObjectAnchor = { revision: number; digest: string; part: string; objectId: string; expectedValueDigest: string };
export type DrawingRun = { text: string; bold?: boolean; italic?: boolean; underline?: boolean; size?: number; color?: string; fontFamily?: string };
export type DrawingParagraph = { runs: DrawingRun[]; align?: "left" | "center" | "right" };
export type DocumentObject = {
  anchor: ObjectAnchor;
  style?: string; footnoteTexts?: string[]; autoFilter?: string; tables?: {name:string;range:string}[]; dropdowns?: {range:string;formula:string}[]; highlights?: {range:string;operator:string;formula:string}[];
  reviews?: { type: string; id: string; author: string; text: string }[];
  kind: "paragraph" | "table" | "cell" | "image" | "slide" | "shape" | "placeholder" | "chart" | "sheet" | "topic";
  text?: string; name?: string; id?: string; notes?: string; address?: string;
  value?: string | number | boolean | null; cachedValue?: string | number | boolean | null; formula?: string; calculationState?: "required";
  placeholderType?: "chart" | "smartart" | "unsupported";
  geometry?: { x: number; y: number; width: number; height: number; rotation?: number };
  groupTransform?: { x: number; y: number; width: number; height: number; childX: number; childY: number; childWidth: number; childHeight: number };
  chart?: OfficeChart; width?: number; height?: number; shapeType?: string; fill?: string;
  paragraphs?: DrawingParagraph[];
  crop?: { left: number; top: number; right: number; bottom: number };
  merges?: { startRow: number; startColumn: number; endRow: number; endColumn: number }[];
  resource?: { part: string; contentType: string; digest: string };
  rows?: DocumentObject[][]; children?: DocumentObject[]; editable: string[];
};
export type DocumentCapabilities = { schemaVersion: "1"; format: DocumentFormat; subformat: string; adapterVersion: string; readable: true; operations: string[]; limits: typeof DOCUMENT_LIMITS };
export type DocumentInspection = { capabilities: DocumentCapabilities; structure: { format: DocumentFormat; objects: DocumentObject[]; calculationState?: "required" } };
export type DocumentChange =
  | { type: "accept_revision" | "reject_revision"; anchor: ObjectAnchor; reviewId: string }
  | { type:"set_chart_point"; anchor:ObjectAnchor; series:string; category:string; expectedValue:number; value:number }
  | { type: "set_slide_notes"; anchor: ObjectAnchor; expectedText: string; text: string }
  | { type: "track_text" | "add_comment"; anchor: ObjectAnchor; expectedText: string; text: string; start?: number }
  | { type: "set_text"; anchor: ObjectAnchor; text: string }
  | { type: "replace_text"; anchor: ObjectAnchor; start: number; end: number; expectedText: string; text: string }
  | { type: "replace_image"; anchor: ObjectAnchor; bytes: Uint8Array; contentType: string }
  | { type: "set_shape"; anchor: ObjectAnchor; geometry?: { x?: number; y?: number; width?: number; height?: number }; fill?: string }
  | { type: "set_cell"; anchor: ObjectAnchor; address?: string; value?: string | number | boolean | null; cachedValue?: string | number | boolean | null; formula?: string }
  | { type: "set_topic_title"; anchor: ObjectAnchor; text: string }
  | { type: "set_topic_notes"; anchor: ObjectAnchor; text: string }
  | { type: "add_topic"; anchor: ObjectAnchor; text: string };
export class DocumentFormatError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.name = "DocumentFormatError"; this.code = code; }
}
function fail(code: string, message: string): never { throw new DocumentFormatError(code, message); }
function invalid(message: string): never { return fail("DOCUMENT_VALIDATION_FAILED", message); }
function unsupported(message: string): never { return fail("UNSUPPORTED_OPERATION", message); }
const sha = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const NS = {
  w: "http://schemas.openxmlformats.org/wordprocessingml/2006/main", p: "http://schemas.openxmlformats.org/presentationml/2006/main",
  a: "http://schemas.openxmlformats.org/drawingml/2006/main", s: "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
  r: "http://schemas.openxmlformats.org/officeDocument/2006/relationships", rel: "http://schemas.openxmlformats.org/package/2006/relationships",
  ct: "http://schemas.openxmlformats.org/package/2006/content-types", xml: "http://www.w3.org/XML/1998/namespace",
};
const serialize = (node: Node) => new XMLSerializer().serializeToString(node);
const elements = (node: Node) => Array.from(node.childNodes ?? []).filter((child): child is Element => child.nodeType === 1);
const is = (node: Element, ns: string, name: string) => node.namespaceURI === ns && node.localName === name;
function descendants(node: Node, ns: string, name: string): Element[] {
  const found: Element[] = [], queue = elements(node).reverse();
  while (queue.length) { const item = queue.pop()!; if (is(item, ns, name)) found.push(item); queue.push(...elements(item).reverse()); }
  return found;
}
const first = (node: Node, ns: string, name: string) => descendants(node, ns, name)[0];
const child = (node: Node, ns: string, name: string) => elements(node).find(item => is(item, ns, name));
const textOf = (node: Node, ns: string) => descendants(node, ns, "t").map(item => item.textContent ?? "").join("");
function safeText(value: unknown): string {
  if (typeof value !== "string" || value.length > DOCUMENT_LIMITS.maxTextLength || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(value)) invalid("文字包含不支持的字符或超出长度限制");
  for (const character of value) if (character.length === 1 && character.charCodeAt(0) >= 0xd800 && character.charCodeAt(0) <= 0xdfff) invalid("文字包含不完整的Unicode字符");
  return value;
}
function xml(bytes: Uint8Array): Document {
  if (bytes.length > DOCUMENT_LIMITS.maxXmlBytes) fail("FILE_LIMIT_EXCEEDED", "XML部件超过限制");
  let source: string;
  try { source = decoder.decode(bytes); } catch { return invalid("XML不是有效UTF-8文本"); }
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(source)) invalid("不接受DTD或实体声明");
  let doc: Document;
  try { doc = new DOMParser({ onError: () => invalid("XML结构无效") }).parseFromString(source, "application/xml"); }
  catch (error) { if (error instanceof DocumentFormatError) throw error; return invalid("XML解析失败"); }
  if (!doc.documentElement) invalid("XML缺少根节点");
  const stack: Array<[Node, number]> = [[doc, 0]]; let count = 0;
  while (stack.length) { const [item, depth] = stack.pop()!; if (++count > DOCUMENT_LIMITS.maxObjects * 10 || depth > DOCUMENT_LIMITS.maxDepth) fail("FILE_LIMIT_EXCEEDED", "XML节点数量或深度超限"); for (const value of elements(item)) stack.push([value, depth + 1]); }
  return doc;
}
function safePart(name: string) { return name.length > 0 && !name.startsWith("/") && !name.includes("\\") && !name.includes("\0") && !name.split("/").some(value => value === ".." || value === ".") && !/^[a-z]:/i.test(name); }
function openZip(bytes: Uint8Array): Record<string, Uint8Array> {
  if (bytes.length > DOCUMENT_LIMITS.maxFileBytes) fail("FILE_LIMIT_EXCEEDED", "文件超过处理上限");
  if (bytes.length < 22) invalid("文件不是有效ZIP包");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) if (view.getUint32(i, true) === 0x06054b50 && i + 22 + view.getUint16(i + 20, true) === bytes.length) { end = i; break; }
  if (end < 0) invalid("ZIP目录缺失");
  const entries = view.getUint16(end + 10, true), directorySize = view.getUint32(end + 12, true), directoryStart = view.getUint32(end + 16, true);
  if (entries === 0xffff || directoryStart === 0xffffffff || view.getUint16(end + 4, true) || view.getUint16(end + 6, true) || view.getUint16(end + 8, true) !== entries) invalid("不支持ZIP64或分卷包");
  if (entries > DOCUMENT_LIMITS.maxEntries) fail("FILE_LIMIT_EXCEEDED", "包部件数量超限");
  if (directoryStart + directorySize !== end) invalid("ZIP目录边界无效");
  let offset = directoryStart, expanded = 0;
  const expected = new Map<string, { size: number; crc: number }>();
  for (let i = 0; i < entries; i++) {
    if (offset + 46 > end || view.getUint32(offset, true) !== 0x02014b50) invalid("ZIP目录损坏");
    const flags = view.getUint16(offset + 8, true), method = view.getUint16(offset + 10, true), compressed = view.getUint32(offset + 20, true), size = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true), extraLength = view.getUint16(offset + 30, true), commentLength = view.getUint16(offset + 32, true), local = view.getUint32(offset + 42, true);
    if ((flags & 1) || ![0, 8].includes(method)) invalid("不支持加密或特殊压缩包");
    if (size > DOCUMENT_LIMITS.maxPartBytes || (expanded += size) > DOCUMENT_LIMITS.maxExpandedBytes) fail("FILE_LIMIT_EXCEEDED", "解压容量超过限制");
    if (offset + 46 + nameLength + extraLength + commentLength > end || local + 30 > directoryStart || view.getUint32(local, true) !== 0x04034b50) invalid("ZIP部件边界无效");
    let name: string; try { name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength)); } catch { return invalid("ZIP部件名称编码无效"); }
    if (!safePart(name) || expected.has(name)) invalid("ZIP部件路径不安全或重复");
    const localNameLength = view.getUint16(local + 26, true), localExtraLength = view.getUint16(local + 28, true), start = local + 30 + localNameLength + localExtraLength;
    if (start + compressed > directoryStart || view.getUint16(local + 8, true) !== method || view.getUint16(local + 6, true) !== flags || !Buffer.from(bytes.subarray(local + 30, local + 30 + localNameLength)).equals(Buffer.from(bytes.subarray(offset + 46, offset + 46 + nameLength)))) invalid("ZIP部件头与目录不一致");
    expected.set(name, { size, crc: view.getUint32(offset + 16, true) }); offset += 46 + nameLength + extraLength + commentLength;
  }
  if (offset !== end) invalid("ZIP目录长度不一致");
  let parts: Record<string, Uint8Array>; try { parts = unzipSync(bytes); } catch { return invalid("ZIP解压失败"); }
  if (Object.keys(parts).length !== expected.size) invalid("ZIP部件数量不一致");
  for (const [name, info] of expected) { const part = parts[name]; if (!part || part.length !== info.size || crc32(part) !== info.crc) invalid("ZIP部件校验失败"); }
  return parts;
}
type Ref = { object: DocumentObject; element?: Element; topic?: Record<string, unknown>; mediaPart?: string; relationship?: Element };
type Model = { input: DocumentInput; parts: Record<string, Uint8Array>; docs: Map<string, Document>; dirty: Set<string>; deleted: Set<string>; refs: Map<string, Ref>; inspection: DocumentInspection; json?: unknown };
function doc(model: Model, part: string) { if (!model.docs.has(part)) { const data = model.parts[part]; if (!data) invalid("所需包部件缺失"); model.docs.set(part, xml(data)); } return model.docs.get(part)!; }
function mark(model: Model, part: string) { model.dirty.add(part); }
function pathOf(element: Element): string { const path: number[] = []; let current: Node | null = element; while (current?.parentNode) { path.push(elements(current.parentNode).indexOf(current as Element)); current = current.parentNode; } return path.reverse().join("."); }
function object(model: Model, part: string, kind: DocumentObject["kind"], element?: Element, extra: Partial<DocumentObject> = {}, identity?: string, topic?: Record<string, unknown>): DocumentObject {
  const id = identity ?? (element ? pathOf(element) : kind);
  const result: DocumentObject = { kind, editable: [], ...extra, anchor: { revision: model.input.revision, digest: model.input.digest, part, objectId: `${kind}:${id}`, expectedValueDigest: sha(element ? serialize(element) : JSON.stringify(topic ?? extra)) } };
  const key = `${part}\0${result.anchor.objectId}`;
  if (model.refs.has(key)) invalid("文档存在重复对象身份");
  if (model.refs.size >= DOCUMENT_LIMITS.maxObjects) fail("FILE_LIMIT_EXCEEDED", "文档对象数量超限");
  model.refs.set(key, { object: result, element, topic }); return result;
}
function relationshipsPart(part: string) { return posix.join(posix.dirname(part), "_rels", `${posix.basename(part)}.rels`); }
function relationship(model: Model, part: string, id: string) { const path = relationshipsPart(part); if (!model.parts[path]) return undefined; return descendants(doc(model, path), NS.rel, "Relationship").find(item => item.getAttribute("Id") === id); }
function targetPart(part: string, relation: Element): string | undefined {
  if (relation.getAttribute("TargetMode") === "External") return undefined;
  const target = relation.getAttribute("Target") ?? "";
  if (target.includes("\\") || target.includes("\0") || target.includes("?") || target.includes("#") || /^[a-z]+:/i.test(target)) invalid("包关系目标无效");
  let decoded: string; try { decoded = decodeURIComponent(target); } catch { return invalid("包关系目标编码无效"); }
  const result = decoded.startsWith("/") ? decoded.slice(1) : posix.normalize(posix.join(posix.dirname(part), decoded));
  if (!safePart(result)) invalid("包关系越界"); return result;
}
function contentType(model: Model, part: string): string {
  if (!model.parts["[Content_Types].xml"]) return "application/octet-stream";
  const root = doc(model, "[Content_Types].xml");
  return descendants(root, NS.ct, "Override").find(item => item.getAttribute("PartName") === `/${part}`)?.getAttribute("ContentType") ?? descendants(root, NS.ct, "Default").find(item => item.getAttribute("Extension")?.toLowerCase() === posix.extname(part).slice(1).toLowerCase())?.getAttribute("ContentType") ?? "application/octet-stream";
}
function validatePackage(model: Model) {
  for (const name of Object.keys(model.parts)) {
    if (/vbaProject|_xmlsignatures/i.test(name)) fail("UNSUPPORTED_FORMAT", "不支持宏或数字签名文档");
    if (!name.endsWith(".rels")) continue;
    const source = name === "_rels/.rels" ? "" : posix.join(posix.dirname(posix.dirname(name)), posix.basename(name, ".rels"));
    const relations = descendants(doc(model, name), NS.rel, "Relationship"), ids = new Set<string>();
    for (const rel of relations) { const id = rel.getAttribute("Id"); if (!id || ids.has(id)) invalid("包关系身份缺失或重复"); ids.add(id); const target = targetPart(source, rel); if (target && !model.parts[target]) invalid("包关系引用部件不存在"); }
  }
  if (model.parts["[Content_Types].xml"] && /macroEnabled|vbaProject/i.test(serialize(doc(model, "[Content_Types].xml")))) fail("UNSUPPORTED_FORMAT", "不支持宏文档");
}
function editableText(element: Element, ns: string) {
  const forbidden = ns === NS.w ? ["fldChar", "instrText", "fldSimple", "ins", "del", "sdt", "tab", "br", "drawing", "object", "sym"] : ["fld", "br"];
  for (const name of forbidden) if (first(element, ns, name)) return false;
  let parent = element.parentNode;
  while (parent?.nodeType === 1) { if ((parent as Element).namespaceURI === ns && forbidden.includes((parent as Element).localName ?? "")) return false; parent = parent.parentNode; }
  return descendants(element, ns, "t").length > 0;
}
function mediaObject(model: Model, part: string, element: Element, geometry?: DocumentObject["geometry"]): DocumentObject {
  const blip = first(element, NS.a, "blip"), rel = blip && relationship(model, part, blip.getAttributeNS(NS.r, "embed") ?? "");
  const media = rel && targetPart(part, rel);
  const mime = media ? contentType(model, media) : "application/octet-stream";
  const result = object(model, part, "image", element, { geometry, ...(is(element, NS.p, "pic") ? { crop: imageCrop(element) } : {}), ...(media ? { resource: { part: media, contentType: mime, digest: sha(model.parts[media]!) } } : {}), editable: media && ["image/png", "image/jpeg"].includes(mime) ? ["replace_image"] : [] });
  const ref = model.refs.get(`${part}\0${result.anchor.objectId}`)!; ref.mediaPart = media; ref.relationship = rel;
  return result;
}
const commentsType = "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml";
const wordMain = "word/document.xml";

function commentsPart(model: Model, create: boolean): string | undefined {
  const rels = relationshipsPart(wordMain);
  const relations = model.parts[rels] ? descendants(doc(model, rels), NS.rel, "Relationship") : [];
  const linked = relations.filter(rel => rel.getAttribute("Type") === NS.r + "/comments");
  if (linked.length > 1) invalid("文档有多个正文批注部件");
  if (linked[0]) {
    const part = targetPart(wordMain, linked[0]);
    if (!part || contentType(model, part) !== commentsType || !is(doc(model, part).documentElement!, NS.w, "comments")) invalid("批注部件无效");
    return part;
  }
  if (!create) return;
  const part = "word/comments.xml";
  const types = doc(model, "[Content_Types].xml");
  if (model.parts[part] || descendants(types, NS.ct, "Override").some(n => n.getAttribute("PartName") === "/" + part)) invalid("文档含未关联的批注部件");
  if (!model.parts[rels]) model.parts[rels] = encoder.encode(`<Relationships xmlns="${NS.rel}"/>`);
  const rd = doc(model, rels);
  const rel = rd.createElementNS(NS.rel, "Relationship");
  rel.setAttribute("Id", "rComments" + randomUUID().replaceAll("-", ""));
  rel.setAttribute("Target", "comments.xml");
  rel.setAttribute("Type", NS.r + "/comments");
  rd.documentElement!.appendChild(rel);
  const override = types.createElementNS(NS.ct, "Override");
  override.setAttribute("PartName", "/" + part);
  override.setAttribute("ContentType", commentsType);
  types.documentElement!.appendChild(override);
  model.parts[part] = encoder.encode(`<w:comments xmlns:w="${NS.w}"/>`);
  mark(model, rels); mark(model, "[Content_Types].xml"); mark(model, part);
  return part;
}

function reviewRuns(p: Element) {
  return elements(p).every(node => {
    if (is(node, NS.w, "pPr") || is(node, NS.w, "commentRangeStart") || is(node, NS.w, "commentRangeEnd")) return true;
    if (is(node, NS.w, "ins") || is(node, NS.w, "del")) return elements(node).every(run => is(run, NS.w, "r") && elements(run).every(n => ["rPr","t","delText"].some(k => is(n, NS.w, k))));
    return is(node, NS.w, "r") && elements(node).every(n => ["rPr", "t", "commentReference"].some(k => is(n, NS.w, k)));
  });
}

function nextWordId(root: Node, kinds: string[]) {
  let highest = -1;
  for (const kind of kinds) for (const node of descendants(root, NS.w, kind)) {
    const value = Number(node.getAttributeNS(NS.w, "id"));
    if (!Number.isSafeInteger(value) || value < 0 || value >= 2147483647) invalid("审阅标识超出范围");
    highest = Math.max(highest, value);
  }
  return highest + 1;
}

function wordNode(d: Document, name: string, id?: number) {
  const n = d.createElementNS(NS.w, "w:" + name);
  if (id !== undefined) n.setAttributeNS(NS.w, "w:id", String(id));
  return n;
}

function reviewRun(run: Element, text: string, deleted = false) {
  const d = run.ownerDocument!;
  const copy = run.cloneNode(false) as Element;
  const style = child(run, NS.w, "rPr");
  if (style) copy.appendChild(style.cloneNode(true));
  const t = wordNode(d, deleted ? "delText" : "t");
  t.setAttributeNS(NS.xml, "xml:space", "preserve"); t.textContent = text;
  copy.appendChild(t);
  return copy;
}

type ReviewChange = Extract<DocumentChange, { type: "track_text" | "add_comment" }>;
function reviewText(model: Model, ref: Ref, change: ReviewChange) {
  const p = ref.element!, d = p.ownerDocument!;
  if (!reviewRuns(p)) unsupported("此段落包含不能拆分的对象");
  const before = inlineText(change.expectedText), content = textOf(p, NS.w);
  const start = change.start ?? content.indexOf(before), end = start + before.length;
  if (!before || !Number.isSafeInteger(start) || start < 0 || content.slice(start, end) !== before ||
      !textBoundary(content,start) || !textBoundary(content,end)) fail("ANCHOR_MISMATCH", "待审阅的原文不匹配");
  if (change.start === undefined && content.indexOf(before,start+1) >= 0) fail("ANCHOR_AMBIGUOUS","本段有多处相同原文，请指定位置");
  const text = inlineText(change.text);
  if (change.type === "track_text" && text === before) return;
  if (change.type === "add_comment" && !text.trim()) invalid("批注内容为空");
  const author = safeText(model.input.reviewAuthor);
  if (!author.trim() || author.length > 160) invalid("缺少有效的审阅人");
  const stamp = (n: Element) => {
    n.setAttributeNS(NS.w, "w:author", author);
    n.setAttributeNS(NS.w, "w:date", new Date().toISOString());
    return n;
  };
  let offset = 0;
  const selected: Element[] = [];
  for (const run of elements(p)) {
    const value = textOf(run, NS.w);
    const from = offset; offset += value.length;
    if (!value || offset <= start || from >= end) continue;
    if (!is(run, NS.w, "r")) {
      if (change.type !== "add_comment" || from < start || offset > end) unsupported("目标与待处理的修订重叠");
      selected.push(run);
      continue;
    }
    if (first(run, NS.w, "commentReference")) unsupported("目标与批注引用重叠");
    const a = Math.max(0, start-from), b = Math.min(value.length, end-from);
    if (!a && b === value.length) { selected.push(run); continue; }
    if (a) p.insertBefore(reviewRun(run, value.slice(0,a)), run);
    const mid = reviewRun(run, value.slice(a,b));
    p.insertBefore(mid,run); selected.push(mid);
    if (b < value.length) p.insertBefore(reviewRun(run, value.slice(b)),run);
    p.removeChild(run);
  }
  const firstRun = selected[0], lastRun = selected.at(-1);
  if (!firstRun || !lastRun) invalid("未找到审阅文字");
  if (change.type === "track_text") {
    const siblings = elements(p);
    const firstIndex = siblings.indexOf(firstRun);
    if (!selected.every((run,i) => siblings[firstIndex+i] === run)) unsupported("目标跨越已有批注或修订边界");
    const id = nextWordId(d, ["ins","del","moveFrom","moveTo"]);
    const del = stamp(wordNode(d, "del", id));
    p.insertBefore(del,firstRun);
    if (text) {
      const ins = stamp(wordNode(d, "ins", id+1));
      ins.appendChild(reviewRun(firstRun, text)); p.insertBefore(ins,firstRun);
    }
    for (const run of selected) {
      del.appendChild(reviewRun(run,textOf(run,NS.w),true)); p.removeChild(run);
    }
  } else {
    const part = commentsPart(model,true)!;
    const cd = doc(model,part);
    const id = Math.max(nextWordId(cd, ["comment"]), nextWordId(d, ["commentRangeStart","commentRangeEnd","commentReference"]));
    const comment = stamp(wordNode(cd,"comment",id)), para = wordNode(cd,"p"), run = wordNode(cd,"r"), t = wordNode(cd,"t");
    t.setAttributeNS(NS.xml,"xml:space","preserve"); t.textContent = text;
    run.appendChild(t); para.appendChild(run); comment.appendChild(para); cd.documentElement!.appendChild(comment);
    p.insertBefore(wordNode(d,"commentRangeStart",id),firstRun);
    const endNode = wordNode(d,"commentRangeEnd",id);
    p.insertBefore(endNode,lastRun.nextSibling);
    const reference = wordNode(d,"r"); reference.appendChild(wordNode(d,"commentReference",id)); p.insertBefore(reference,endNode.nextSibling);
    mark(model,part);
  }
  mark(model,wordMain);
}

function decideRevision(model: Model, ref: Ref, change: Extract<DocumentChange,{type:"accept_revision"|"reject_revision"}>) {
  const p = ref.element!;
  const revisions = elements(p).filter(node => (is(node,NS.w,"ins") || is(node,NS.w,"del")) && node.getAttributeNS(NS.w,"id") === change.reviewId);
  if (revisions.length !== 1 || !reviewRuns(p)) invalid("段落中的修订无法唯一定位");
  const rev = revisions[0]!;
  const inserted = is(rev,NS.w,"ins");
  if ((change.type === "accept_revision") === inserted) {
    for (const run of elements(rev)) {
      for (const t of descendants(run,NS.w,"delText")) {
        const restored = wordNode(t.ownerDocument!,"t");
        if (t.getAttributeNS(NS.xml,"space") === "preserve") restored.setAttributeNS(NS.xml,"xml:space","preserve");
        restored.textContent = t.textContent;
        run.replaceChild(restored,t);
      }
      p.insertBefore(run,rev);
    }
  }
  p.removeChild(rev);
  mark(model,wordMain);
}
function inspectWord(model: Model): DocumentObject[] {
  const part = "word/document.xml", document = doc(model, part);
  if (!is(document.documentElement!, NS.w, "document")) fail("UNSUPPORTED_FORMAT", "仅支持标准DOCX文档结构");
  const body = child(document.documentElement!, NS.w, "body"); if (!body) invalid("DOCX缺少正文");
  const settings = model.parts["word/settings.xml"] && first(doc(model,"word/settings.xml"),NS.w,"documentProtection");
  const protectedDocument = settings && ["1","true","on"].includes(settings.getAttributeNS(NS.w,"enforcement") ?? "");
  const partName = commentsPart(model,false);
  const commentMap = new Map((partName ? descendants(doc(model,partName),NS.w,"comment") : []).map(c => [c.getAttributeNS(NS.w,"id"),c]));
  const footnoteLink = model.parts[relationshipsPart(part)] && descendants(doc(model,relationshipsPart(part)),NS.rel,"Relationship").find(r=>r.getAttribute("Type")===NS.r+"/footnotes");
  const footnotePart = footnoteLink && targetPart(part,footnoteLink);
  const footnotes = new Map((footnotePart && model.parts[footnotePart] ? descendants(doc(model,footnotePart),NS.w,"footnote") : []).map(n=>[n.getAttributeNS(NS.w,"id"),textOf(n,NS.w)]));
  const parse = (node: Element): DocumentObject[] => {
    if (is(node, NS.w, "p")) {
      const images = descendants(node, NS.w, "drawing").map(item => mediaObject(model, part, item));
      const editable = editableText(node, NS.w) ? ["set_text", "replace_text"] : [];
      if (!protectedDocument && reviewRuns(node) && textOf(node,NS.w)) editable.push("track_text","add_comment");
      const records = [...descendants(node,NS.w,"ins"), ...descendants(node,NS.w,"del"), ...descendants(node,NS.w,"commentReference").flatMap(ref => commentMap.get(ref.getAttributeNS(NS.w,"id")) ?? [])];
      if (!protectedDocument && reviewRuns(node) && records.some(n=>is(n,NS.w,"ins") || is(n,NS.w,"del"))) editable.push("accept_revision","reject_revision");
      const reviews = records.map(n => ({ type: n.localName!, id: n.getAttributeNS(NS.w,"id") ?? "", author: n.getAttributeNS(NS.w,"author") ?? "", text: n.localName === "del" ? descendants(n,NS.w,"delText").map(t=>t.textContent).join("") : textOf(n,NS.w) }));
      const footnoteTexts=descendants(node,NS.w,"footnoteReference").map(n=>footnotes.get(n.getAttributeNS(NS.w,"id"))).filter((t):t is string=>t!==undefined);
      const style=first(node,NS.w,"pStyle")?.getAttributeNS(NS.w,"val");
      return [object(model, part, "paragraph", node, { ...(style?{style}:{}), ...(footnoteTexts.length?{footnoteTexts}:{}), text: textOf(node, NS.w), editable, ...(reviews.length ? {reviews} : {}), children: images })];
    }
    if (is(node, NS.w, "tbl")) {
      const rows = elements(node).filter(item => is(item, NS.w, "tr")).map(row => elements(row).filter(item => is(item, NS.w, "tc")).map(cell => object(model, part, "cell", cell, { text: textOf(cell, NS.w), children: elements(cell).flatMap(parse) })));
      return [object(model, part, "table", node, { rows })];
    }
    return elements(node).flatMap(parse);
  };
  return elements(body).flatMap(parse);
}
function numberAttribute(element: Element | undefined, name: string, value = 0) { const source = element?.getAttribute(name); if (!source) return value; const result = Number(source); if (!Number.isFinite(result)) invalid("坐标不是有效数值"); return result; }
function geometryOf(element: Element, inherited: Element[] = []): DocumentObject["geometry"] {
  const transforms = [element, ...inherited].flatMap(item => {
    const properties = child(item, NS.p, "spPr") ?? child(item, NS.p, "grpSpPr");
    const transform = child(item, NS.p, "xfrm") ?? (properties && child(properties, NS.a, "xfrm"));
    return transform ? [transform] : [];
  });
  const off = transforms.map(item => child(item, NS.a, "off")).find(Boolean), ext = transforms.map(item => child(item, NS.a, "ext")).find(Boolean);
  if (!off || !ext) return undefined;
  return { x: numberAttribute(off, "x"), y: numberAttribute(off, "y"), width: numberAttribute(ext, "cx"), height: numberAttribute(ext, "cy"), rotation: numberAttribute(transforms.find(item => item.hasAttribute("rot")), "rot") / 60000 };
}
function relatedSlideRoot(model: Model, part: string, relationType: "slideLayout" | "slideMaster"): { part: string; root: Element } | undefined {
  const path = relationshipsPart(part); if (!model.parts[path]) return undefined;
  const relations = descendants(doc(model, path), NS.rel, "Relationship").filter(item => item.getAttribute("Type") === `${NS.r}/${relationType}`);
  if (relations.length > 1) invalid("幻灯片版式或母版关系不唯一");
  if (!relations.length) return undefined;
  const target = targetPart(part, relations[0]!); if (!target) invalid("幻灯片版式或母版不能使用外部关系");
  const root = doc(model, target).documentElement!;
  if (!is(root, NS.p, relationType === "slideLayout" ? "sldLayout" : "sldMaster")) invalid("幻灯片版式或母版结构无效");
  return { part: target, root };
}
function placeholder(element: Element): Element | undefined {
  const properties = elements(element).find(item => item.namespaceURI === NS.p && ["nvSpPr", "nvPicPr", "nvGraphicFramePr"].includes(item.localName ?? ""));
  const nonvisual = properties && child(properties, NS.p, "nvPr");
  return nonvisual && child(nonvisual, NS.p, "ph");
}
function inheritedPlaceholder(element: Element, root: Element | undefined, byType = false): Element | undefined {
  const source = placeholder(element), tree = root && first(root, NS.p, "spTree"); if (!source || !tree) return undefined;
  const baseType = (type: string) => type === "ctrTitle" ? "title" : ["obj", "chart", "tbl", "clipArt", "dgm", "media", "pic", "subTitle"].includes(type) ? "body" : type;
  const matches = elements(tree).filter(item => {
    const candidate = placeholder(item); if (!candidate) return false;
    return byType ? (candidate.getAttribute("type") ?? "obj") === baseType(source.getAttribute("type") ?? "obj") : numberAttribute(candidate, "idx") === numberAttribute(source, "idx");
  });
  if (matches.length > 1) invalid("幻灯片占位对象继承关系不唯一");
  return matches[0];
}
function imageCrop(element: Element): DocumentObject["crop"] {
  const fill = child(element, NS.p, "blipFill"), rectangle = fill && child(fill, NS.a, "srcRect");
  if (!rectangle) return undefined;
  const ratio = (name: string) => {
    const source = rectangle.getAttribute(name) ?? "0";
    const value = source.endsWith("%") ? Number(source.slice(0, -1)) / 100 : Number(source) / 100000;
    if (!Number.isFinite(value)) invalid("图片裁剪比例无效");
    return value;
  };
  const crop = { left: ratio("l"), top: ratio("t"), right: ratio("r"), bottom: ratio("b") };
  if (Object.values(crop).some(value => value < 0 || value > 1) || crop.left + crop.right >= 1 || crop.top + crop.bottom >= 1) unsupported("暂不支持扩展图片边界或完全裁切图片");
  return crop;
}
function drawingRunStyle(properties: Element | undefined, text: string): Omit<DrawingRun, "text"> {
  if (!properties) return {};
  const style: Omit<DrawingRun, "text"> = {};
  for (const [name, key] of [["b", "bold"], ["i", "italic"]] as const) {
    const value = properties.getAttribute(name);
    if (value !== null) { if (!["0", "1", "false", "true"].includes(value)) invalid("文字样式布尔值无效"); style[key] = value === "1" || value === "true"; }
  }
  const underline = properties.getAttribute("u"); if (underline !== null) style.underline = underline !== "none";
  const size = properties.getAttribute("sz");
  if (size !== null) { const value = Number(size); if (!Number.isInteger(value) || value < 100 || value > 400000) invalid("文字字号超出范围"); style.size = value / 100; }
  const fill = child(properties, NS.a, "solidFill"), rgb = fill && child(fill, NS.a, "srgbClr");
  if (rgb && elements(rgb).length === 0) { const value = rgb.getAttribute("val") ?? ""; if (!/^[a-f0-9]{6}$/i.test(value)) invalid("文字颜色无效"); style.color = `#${value.toUpperCase()}`; }
  const scripts = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text) ? ["ea", "latin"] : ["latin", "ea"];
  for (const script of scripts) { const name = child(properties, NS.a, script)?.getAttribute("typeface"); if (name && !name.startsWith("+")) { style.fontFamily = safeText(name); break; } }
  return style;
}
function drawingParagraphs(element: Element): DrawingParagraph[] {
  const body = child(element, NS.p, "txBody") ?? child(element, NS.a, "txBody");
  if (!body) return [];
  return elements(body).filter(item => is(item, NS.a, "p")).map(paragraph => {
    const properties = child(paragraph, NS.a, "pPr"), defaults = properties && child(properties, NS.a, "defRPr");
    const alignment = properties?.getAttribute("algn"), align = alignment === "l" ? "left" : alignment === "ctr" ? "center" : alignment === "r" ? "right" : undefined;
    const runs = elements(paragraph).filter(item => ["r", "fld", "br"].some(name => is(item, NS.a, name))).map(run => {
      const text = is(run, NS.a, "br") ? "\n" : child(run, NS.a, "t")?.textContent ?? "";
      return { text, ...drawingRunStyle(defaults, text), ...drawingRunStyle(child(run, NS.a, "rPr"), text) };
    });
    return { runs, ...(align ? { align } : {}) };
  });
}
function speakerNotes(model:Model, slidePart:string) {
  const rels=relationshipsPart(slidePart);
  if (!model.parts[rels]) return;
  const links=descendants(doc(model,rels),NS.rel,"Relationship").filter(r=>r.getAttribute("Type")===NS.r+"/notesSlide");
  if (links.length!==1) return;
  const part=targetPart(slidePart,links[0]!);
  if (!part || !model.parts[part]) return;
  const shapes=descendants(doc(model,part),NS.p,"sp").filter(s=>first(s,NS.p,"ph")?.getAttribute("type")==="body");
  if (shapes.length!==1) return;
  const body=child(shapes[0]!,NS.p,"txBody");
  if (!body) return;
  const paragraphs=elements(body).filter(n=>is(n,NS.a,"p"));
  const plain=paragraphs.every(p=>elements(p).filter(n=>is(n,NS.a,"r")).length<=1 && elements(p).every(n=>is(n,NS.a,"pPr") || is(n,NS.a,"endParaRPr") || is(n,NS.a,"r") && elements(n).every(r=>is(r,NS.a,"t") || is(r,NS.a,"rPr") && !elements(r).length)));
  return {part,body,paragraphs,plain,text:paragraphs.map(p=>textOf(p,NS.a)).join("\n")};
}
function setChartPoint(model: Model, ref: Ref, change: Extract<DocumentChange,{type:"set_chart_point"}>) {
  const chartNS = "http://schemas.openxmlformats.org/drawingml/2006/chart";
  const seriesName=safeText(change.series), category=safeText(change.category);
  if (!Number.isFinite(change.expectedValue) || !Number.isFinite(change.value)) invalid("图表数据点须为有限数值");
  const locate=(part:string,relationId:string,kind:string) => {
    const rel=relationship(model,part,relationId);
    if (!rel || rel.getAttribute("Type")!==NS.r+"/"+kind) unsupported("图表没有可编辑的内嵌数据");
    const target=targetPart(part,rel);
    if (!target || !model.parts[target]) unsupported("未找到图表内部数据");
    // 被多个对象引用的部件不能按单个数据点原位写入。
    let links=0;
    for (const path of Object.keys(model.parts).filter(p=>p.endsWith(".rels"))) {
      const owner=path==="_rels/.rels"?"":posix.join(posix.dirname(posix.dirname(path)),posix.basename(path,".rels"));
      for (const item of descendants(doc(model,path),NS.rel,"Relationship"))
        if (item.getAttribute("Type")===NS.r+"/"+kind && targetPart(owner,item)===target) links++;
    }
    if (links!==1) unsupported("图表或内嵌工作簿被多个对象共享");
    return target;
  };
  const slidePart=ref.object.anchor.part;
  const relId=first(ref.element!,chartNS,"chart")?.getAttributeNS(NS.r,"id")??"";
  if (descendants(doc(model,slidePart),chartNS,"chart").filter(n=>n.getAttributeNS(NS.r,"id")===relId).length!==1) unsupported("同一图表用于多个对象");
  const chartPart=locate(slidePart,relId,"chart"), chartDoc=doc(model,chartPart);
  const chart=readOfficeChart(chartDoc);
  if (!chart) unsupported("图表类型暂不支持编辑数据点");
  const row=chart.labels.indexOf(category), seriesIndex=chart.series.findIndex(s=>s.name===seriesName);
  if (row<0 || chart.labels.lastIndexOf(category)!==row || seriesIndex<0 || chart.series.filter(s=>s.name===seriesName).length!==1)
    invalid("系列和分类不能唯一定位数据点");
  if (chart.series[seriesIndex]!.values[row]!==change.expectedValue) invalid("图表数据点的原值已变化");
  if ((chart.type==="pie" || chart.type==="doughnut") && (change.value<0 || !chart.series[seriesIndex]!.values.some((v,i)=>(i===row?change.value:v)>0))) invalid("占比图数据无效");
  const series=descendants(chartDoc,chartNS,"ser")[seriesIndex]!, val=child(series,chartNS,"val");
  const numRef=val && child(val,chartNS,"numRef"), formula=numRef && child(numRef,chartNS,"f"), cache=numRef && child(numRef,chartNS,"numCache");
  const data=first(chartDoc,chartNS,"externalData");
  if (!formula || !cache || !data) unsupported("图表缺少原生数列或内嵌工作簿");
  const seriesRange=/^(?:'((?:[^']|'')+)'|([^!'[\]]+))!\$?([A-Z]{1,3})\$?([1-9]\d*)(?::\$?([A-Z]{1,3})\$?([1-9]\d*))?$/;
  const range=seriesRange.exec(formula.textContent??"");
  if (!range || (range[5] && range[3]!==range[5]) || Number(range[6]??range[4])-Number(range[4])+1!==chart.labels.length)
    unsupported("图表数据须为同列连续区域");
  const sheetName=range[1]?.replaceAll("''","'")??range[2]!, address=range[3]+String(Number(range[4])+row);
  const sourceRow=Number(range[4])+row;
  for (const f of descendants(chartDoc,chartNS,"f").filter(n=>n!==formula)) {
    const other=seriesRange.exec(f.textContent??"");
    if (!other) unsupported("图表有无法核对的共享数据区域");
    const col=checkAddress(address).column;
    if ((other[1]?.replaceAll("''","'")??other[2])===sheetName && col>=checkAddress(other[3]+"1").column && col<=checkAddress((other[5]??other[3])+"1").column && sourceRow>=Number(other[4]) && sourceRow<=Number(other[6]??other[4]))
      unsupported("该数据点与其他数列或标签共用单元格");
  }
  const bookPart=locate(chartPart,data.getAttributeNS(NS.r,"id")??"","package");
  const input={name:"内嵌图表.xlsx",bytes:model.parts[bookPart]!,revision:1,digest:sha(model.parts[bookPart]!)};
  const book=modelOf(input);
  const sheet=book.inspection.structure.objects.find(s=>s.name===sheetName), cell=sheet?.children?.find(c=>c.address===address);
  if (!cell || cell.value!==change.expectedValue || cell.formula || !cell.editable.includes("set_cell")) invalid("内嵌表格原值不符或含受保护的公式");
  if (book.inspection.structure.objects.some(s=>s.children?.some(c=>c.formula))) unsupported("含依赖公式的内嵌表需原生重算");
  if (change.value===change.expectedValue) return;
  const point=elements(cache).find(p=>is(p,chartNS,"pt") && p.getAttribute("idx")===String(row));
  const v=point && child(point,chartNS,"v");
  if (!v) invalid("缺少对应的图表缓存点");
  const saved=editDocument({...input,changes:[{type:"set_cell",anchor:cell.anchor,value:change.value}]});
  v.textContent=String(change.value);
  model.parts[bookPart]=saved.bytes; mark(model,bookPart);mark(model,chartPart);
}

function setSlideNotes(model:Model,ref:Ref,change:Extract<DocumentChange,{type:"set_slide_notes"}>) {
  const note=speakerNotes(model,ref.object.anchor.part);
  if (!note?.plain || note.text!==change.expectedText) invalid("备注已变化或包含复杂格式");
  const text=safeText(change.text);
  if (note.text===text) return;
  const d=note.body.ownerDocument!;
  for (const p of note.paragraphs) note.body.removeChild(p);
  for (const [i,line] of text.split("\n").entries()) {
    const prototype=note.paragraphs[Math.min(i,note.paragraphs.length-1)];
    const p=prototype ? prototype.cloneNode(true) as Element : d.createElementNS(NS.a,"a:p");
    let r=child(p,NS.a,"r");
    if (!r) { r=d.createElementNS(NS.a,"a:r"); p.insertBefore(r,child(p,NS.a,"endParaRPr")??null); }
    for (const t of elements(r).filter(n=>is(n,NS.a,"t"))) r.removeChild(t);
    const t=d.createElementNS(NS.a,"a:t"); t.textContent=line; r.appendChild(t); note.body.appendChild(p);
  }
  mark(model,note.part);
}
function inspectPresentation(model: Model): DocumentObject[] {
  const main = doc(model, "ppt/presentation.xml");
  if (!is(main.documentElement!, NS.p, "presentation")) fail("UNSUPPORTED_FORMAT", "仅支持标准PPTX结构");
  const size = first(main, NS.p, "sldSz");
  return descendants(main, NS.p, "sldId").map((slide, index) => {
    const rel = relationship(model, "ppt/presentation.xml", slide.getAttributeNS(NS.r, "id") ?? ""), part = rel && targetPart("ppt/presentation.xml", rel);
    if (!part) invalid("幻灯片关系无效");
    const root = doc(model, part).documentElement!, layout = relatedSlideRoot(model, part, "slideLayout"), master = layout && relatedSlideRoot(model, layout.part, "slideMaster");
    const parse = (item: Element): DocumentObject[] => {
      const layoutShape = inheritedPlaceholder(item, layout?.root), masterShape = layoutShape && inheritedPlaceholder(layoutShape, master?.root, true);
      const geometry = geometryOf(item, [layoutShape, masterShape].filter((value): value is Element => !!value));
      if (is(item, NS.p, "sp")) {
        const properties = child(item, NS.p, "spPr"), fill = properties && child(properties, NS.a, "solidFill"), color = fill && child(fill, NS.a, "srgbClr"), shape = properties && child(properties, NS.a, "prstGeom");
        return [object(model, part, "shape", item, { geometry, text: textOf(item, NS.a), paragraphs: drawingParagraphs(item), shapeType: shape?.getAttribute("prst") ?? undefined, fill: color?.getAttribute("val") ?? undefined, editable: [...(editableText(item, NS.a) ? ["set_text", "replace_text"] : []), ...(shape && geometryOf(item) ? ["set_shape"] : [])] })];
      }
      if (is(item, NS.p, "pic")) return [mediaObject(model, part, item, geometry)];
      if (is(item, NS.p, "graphicFrame")) {
        const table = first(item, NS.a, "tbl");
        if (table) return [object(model, part, "table", item, { geometry, rows: elements(table).filter(row => is(row, NS.a, "tr")).map(row => elements(row).filter(cell => is(cell, NS.a, "tc")).map(cell => object(model, part, "cell", cell, { text: textOf(cell, NS.a), paragraphs: drawingParagraphs(cell), editable: editableText(cell, NS.a) ? ["set_text", "replace_text"] : [] }))) })];
        const data = first(item, NS.a, "graphicData"), uri = data?.getAttribute("uri") ?? "";
        if(uri==="http://schemas.openxmlformats.org/drawingml/2006/chart" && data){
          const ref=data.getElementsByTagNameNS(uri,"chart")[0]?.getAttributeNS(NS.r,"id");
          const rel=ref && relationship(model,part,ref), target=rel && targetPart(part,rel);
          const chart=target && model.parts[target] && readOfficeChart(doc(model,target));
          if(chart)return [object(model,part,"chart",item,{geometry,chart,editable:["set_chart_point"]})];
        }
        return [object(model, part, "placeholder", item, { geometry, placeholderType: uri.includes("chart") ? "chart" : uri.includes("diagram") ? "smartart" : "unsupported" })];
      }
      if (is(item, NS.p, "grpSp")) {
        const xfrm = first(item, NS.a, "xfrm"), off = xfrm && child(xfrm, NS.a, "off"), ext = xfrm && child(xfrm, NS.a, "ext"), chOff = xfrm && child(xfrm, NS.a, "chOff"), chExt = xfrm && child(xfrm, NS.a, "chExt");
        return [object(model, part, "shape", item, { geometry, groupTransform: { x: numberAttribute(off, "x"), y: numberAttribute(off, "y"), width: numberAttribute(ext, "cx"), height: numberAttribute(ext, "cy"), childX: numberAttribute(chOff, "x"), childY: numberAttribute(chOff, "y"), childWidth: numberAttribute(chExt, "cx"), childHeight: numberAttribute(chExt, "cy") }, children: elements(item).flatMap(parse) })];
      }
      return [];
    };
    const tree = first(root, NS.p, "spTree"); if (!tree) invalid("幻灯片缺少对象树");
    const notes=speakerNotes(model,part);
    return object(model, part, "slide", root, { ...(notes ? {notes:notes.text,editable:notes.plain ? ["set_slide_notes"] : []} : {}), name: `第 ${index + 1} 页`, width: numberAttribute(size, "cx"), height: numberAttribute(size, "cy"), children: elements(tree).flatMap(parse) });
  });
}
function cellValue(model: Model, cell: Element): string | number | boolean | null {
  const type = cell.getAttribute("t"), value = child(cell, NS.s, "v")?.textContent ?? "";
  if (child(cell, NS.s, "f") && !value) return null;
  if (type === "inlineStr") return textOf(cell, NS.s);
  if (type === "s") { const strings = model.parts["xl/sharedStrings.xml"] ? descendants(doc(model, "xl/sharedStrings.xml"), NS.s, "si") : []; const index = Number(value); if (!Number.isSafeInteger(index) || index < 0 || !strings[index]) invalid("共享字符串引用无效"); return textOf(strings[index]!, NS.s); }
  if (type === "b") return value === "1";
  if (["str", "e", "d"].includes(type ?? "")) return value;
  if (!value) return null; const number = Number(value); return Number.isFinite(number) ? number : value;
}
function inspectWorkbook(model: Model): DocumentObject[] {
  const main = doc(model, "xl/workbook.xml"); if (!is(main.documentElement!, NS.s, "workbook")) fail("UNSUPPORTED_FORMAT", "仅支持标准XLSX结构");
  const calculation = first(main.documentElement!, NS.s, "calcPr");
  const enabled = (value: string | null | undefined) => value === "1" || value === "true";
  const recalculate = enabled(calculation?.getAttribute("fullCalcOnLoad")) || enabled(calculation?.getAttribute("forceFullCalc"))
    || ["0", "false"].includes(calculation?.getAttribute("calcCompleted") ?? "");
  return descendants(main, NS.s, "sheet").map(sheet => {
    const rel = relationship(model, "xl/workbook.xml", sheet.getAttributeNS(NS.r, "id") ?? ""), part = rel && targetPart("xl/workbook.xml", rel); if (!part) invalid("工作表关系无效");
    const root = doc(model, part).documentElement!, protection = first(root, NS.s, "sheetProtection");
    const sheetRecalculate = recalculate || enabled(first(root, NS.s, "sheetCalcPr")?.getAttribute("fullCalcOnLoad"));
    const cells = descendants(root, NS.s, "c").map(cell => {
      const address = cell.getAttribute("r") ?? ""; checkAddress(address);
      const formula = child(cell, NS.s, "f"), complexFormula = formula?.hasAttribute("t");
      const value = cellValue(model, cell);
      const pending = formula && (model.input.useWorkbookCache === false || sheetRecalculate || value === null);
      return object(model, part, "cell", cell, { address, value: formula ? null : value, ...(formula ? { cachedValue: value, formula: formula.textContent ?? "" } : {}), ...(pending ? { calculationState: "required" as const } : {}), editable: protection || complexFormula ? [] : ["set_cell"] });
    });
    const merges = descendants(root, NS.s, "mergeCell").map(merge => {
      const bounds = (merge.getAttribute("ref") ?? "").split(":"); if (bounds.length !== 2) invalid("合并区域范围无效");
      const start = checkAddress(bounds[0]!), end = checkAddress(bounds[1]!);
      if (start.row > end.row || start.column > end.column) invalid("合并区域范围倒置");
      return { startRow: start.row, startColumn: start.column, endRow: end.row, endColumn: end.column };
    });
    const autoFilter=child(root,NS.s,"autoFilter")?.getAttribute("ref");
    const tables=descendants(root,NS.s,"tablePart").flatMap(node=>{
      const rel=relationship(model,part,node.getAttributeNS(NS.r,"id")??"");
      const path=rel && targetPart(part,rel);
      if (!path || !model.parts[path]) return [];
      const t=doc(model,path).documentElement!;
      return [{name:t.getAttribute("displayName")??"",range:t.getAttribute("ref")??""}];
    });
    const dropdowns=descendants(root,NS.s,"dataValidation").filter(n=>n.getAttribute("type")==="list").map(n=>({range:n.getAttribute("sqref")??"",formula:first(n,NS.s,"formula1")?.textContent??""}));
    const highlights=descendants(root,NS.s,"conditionalFormatting").flatMap(n=>descendants(n,NS.s,"cfRule").filter(r=>r.getAttribute("type")==="cellIs").map(r=>({range:n.getAttribute("sqref")??"",operator:r.getAttribute("operator")??"",formula:first(r,NS.s,"formula")?.textContent??""})));
    return object(model, part, "sheet", root, { ...(autoFilter?{autoFilter}:{}), ...(tables.length?{tables}:{}), ...(dropdowns.length?{dropdowns}:{}), ...(highlights.length?{highlights}:{}), name: sheet.getAttribute("name") ?? "", children: cells, merges, editable: protection ? [] : ["set_cell"] });
  });
}
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function inspectMind(model: Model): DocumentObject[] {
  if (model.parts["content.json"]) {
    const source = model.parts["content.json"]!; if (source.length > DOCUMENT_LIMITS.maxXmlBytes) fail("FILE_LIMIT_EXCEEDED", "思维导图内容超过限制");
    let value: unknown; try { value = JSON.parse(decoder.decode(source)); } catch { return invalid("XMind JSON无效"); }
    const stack: Array<[unknown, number]> = [[value, 0]]; let count = 0;
    while (stack.length) { const [item, depth] = stack.pop()!; if (++count > DOCUMENT_LIMITS.maxObjects * 10 || depth > DOCUMENT_LIMITS.maxDepth) fail("FILE_LIMIT_EXCEEDED", "思维导图结构深度或节点数量超限"); if (typeof item === "number" && (!Number.isFinite(item) || (Number.isInteger(item) && !Number.isSafeInteger(item)))) unsupported("思维导图包含无法无损保存的数值"); if (Array.isArray(item)) stack.push(...item.map(value => [value, depth + 1] as [unknown, number])); else if (record(item)) stack.push(...Object.values(item).map(value => [value, depth + 1] as [unknown, number])); }
    if (!Array.isArray(value)) invalid("XMind内容必须是工作表数组"); model.json = value;
    const ids = new Set<string>();
    const topic = (value: unknown, depth: number): DocumentObject => {
      if (depth > DOCUMENT_LIMITS.maxDepth) fail("FILE_LIMIT_EXCEEDED", "主题层级超过限制");
      if (!record(value) || typeof value.id !== "string" || !value.id || ids.has(value.id) || typeof value.title !== "string") invalid("主题身份或标题无效");
      ids.add(value.id); const groups = value.children;
      if (groups !== undefined && !record(groups)) invalid("主题子节点结构无效");
      const children: DocumentObject[] = [];
      if (record(groups)) for (const values of Object.values(groups)) { if (!Array.isArray(values)) invalid("主题子节点集合无效"); for (const item of values) children.push(topic(item, depth + 1)); }
      const notes = record(value.notes) && record(value.notes.plain) && typeof value.notes.plain.content === "string" ? value.notes.plain.content : "";
      const richNotes = record(value.notes) && Object.keys(value.notes).some(key => key !== "plain");
      return object(model, "content.json", "topic", undefined, { id: value.id, text: value.title, notes, children, editable: ["set_topic_title", "add_topic", ...(!richNotes ? ["set_topic_notes"] : [])] }, value.id, value);
    };
    return value.map(sheet => { if (!record(sheet) || typeof sheet.id !== "string" || typeof sheet.title !== "string") invalid("思维导图工作表无效"); return object(model, "content.json", "sheet", undefined, { id: sheet.id, name: sheet.title, children: [topic(sheet.rootTopic, 0)] }, sheet.id, sheet); });
  }
  const part = "content.xml", main = doc(model, part), ns = main.documentElement?.namespaceURI;
  if (!ns || !ns.startsWith("urn:xmind:xmap:xmlns:content:")) fail("UNSUPPORTED_FORMAT", "未验证的XMind XML格式");
  const ids = new Set<string>();
  const topic = (value: Element): DocumentObject => {
    const id = value.getAttribute("id"); if (!id || ids.has(id)) invalid("主题身份缺失或重复"); ids.add(id);
    const children = child(value, ns, "children"), notes = child(value, ns, "notes"), richNotes = notes && elements(notes).some(item => item.localName !== "plain");
    return object(model, part, "topic", value, { id, text: child(value, ns, "title")?.textContent ?? "", notes: notes ? child(notes, ns, "plain")?.textContent ?? "" : "", children: children ? elements(children).flatMap(group => elements(group).filter(item => is(item, ns, "topic")).map(topic)) : [], editable: ["set_topic_title", "add_topic", ...(!richNotes ? ["set_topic_notes"] : [])] });
  };
  return elements(main.documentElement!).filter(item => is(item, ns, "sheet")).map(sheet => { const root = child(sheet, ns, "topic"); if (!root) invalid("思维导图缺少根主题"); return object(model, part, "sheet", sheet, { name: child(sheet, ns, "title")?.textContent ?? "", children: [topic(root)] }); });
}
function modelOf(input: DocumentInput): Model {
  if (!Number.isSafeInteger(input.revision) || input.revision < 1 || !/^[a-f0-9]{64}$/i.test(input.digest) || sha(input.bytes) !== input.digest.toLowerCase()) fail("REVISION_CONFLICT", "内容摘要或版本不匹配");
  if (input.bytes.length <= DOCUMENT_LIMITS.maxFileBytes && /\.(xlsx|docx|pptx)$/i.test(input.name) &&
      Buffer.from(input.bytes.subarray(0, 8)).toString("hex") === "d0cf11e0a1b11ae1") {
    let container;
    try { container = CFB.read(Buffer.from(input.bytes), { type: "buffer" }); }
    catch { return invalid("Office 复合文件目录无效"); }
    if (["/EncryptionInfo", "/EncryptedPackage"].every(path => {
      const entry = CFB.find(container, path);
      return entry?.type === 2 && entry.size > 8;
    })) fail("DOCUMENT_ENCRYPTED", "此文件已加密。请在 WPS 或 Office 中解除打开密码后再试。");
    return invalid("文件内容与 Office 扩展名不匹配");
  }
  const parts = openZip(input.bytes);
  const candidates: DocumentFormat[] = [];
  if (parts["word/document.xml"]) candidates.push("docx"); if (parts["ppt/presentation.xml"]) candidates.push("pptx"); if (parts["xl/workbook.xml"]) candidates.push("xlsx"); if (parts["content.json"] || parts["content.xml"]) candidates.push("xmind");
  if (candidates.length !== 1) fail("UNSUPPORTED_FORMAT", "文件实际包格式不支持或存在歧义");
  const format = candidates[0]!;
  if (posix.extname(input.name).toLowerCase() !== `.${format}`) fail("UNSUPPORTED_FORMAT", "文件扩展名与实际格式不一致");
  if (format !== "xmind" && (!parts["[Content_Types].xml"] || !parts["_rels/.rels"])) invalid("Office包清单缺失");
  const inspection: DocumentInspection = { capabilities: { schemaVersion: "1", format, subformat: format === "xmind" ? parts["content.json"] ? "json" : "xml" : "ooxml-transitional", adapterVersion: DOCUMENT_ADAPTER_VERSION, readable: true, operations: [], limits: DOCUMENT_LIMITS }, structure: { format, objects: [] } };
  const model: Model = { input, parts, docs: new Map(), dirty: new Set(), deleted: new Set(), refs: new Map(), inspection };
  validatePackage(model);
  if (format !== "xmind") {
    const mainPart = format === "docx" ? "word/document.xml" : format === "pptx" ? "ppt/presentation.xml" : "xl/workbook.xml";
    const officeRelations = descendants(doc(model, "_rels/.rels"), NS.rel, "Relationship").filter(item => item.getAttribute("Type") === `${NS.r}/officeDocument`);
    if (officeRelations.length !== 1 || targetPart("", officeRelations[0]!) !== mainPart) invalid("Office主文档关系无效");
    const expectedType = format === "docx" ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml" : format === "pptx" ? "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml";
    if (contentType(model, mainPart) !== expectedType) invalid("Office主文档类型无效");
  }
  inspection.structure.objects = format === "docx" ? inspectWord(model) : format === "pptx" ? inspectPresentation(model) : format === "xlsx" ? inspectWorkbook(model) : inspectMind(model);
  inspection.capabilities.operations = [...new Set([...model.refs.values()].flatMap(ref => ref.object.editable))];
  if (format === "xlsx" && [...model.refs.values()].some(ref => ref.object.calculationState === "required")) inspection.structure.calculationState = "required";
  return model;
}
export function inspectDocument(input: DocumentInput): DocumentInspection { return modelOf(input).inspection; }
// 对受管排版引擎另行限制可输入的语法。仅做结构读取和无损保存时仍可保留未知部件。
export function assertRenderableCandidate(input: DocumentInput): void {
  const {parts} = modelOf(input);
  let remaining = DOCUMENT_LIMITS.maxExpandedBytes;
  const reject = (part: string, detail: string): never => unsupported("分页未核准 " + part + "：" + detail);
  const scan = (archive: Record<string, Uint8Array>, nested: boolean) => {
    for (const [part, bytes] of Object.entries(archive)) {
      if (part.endsWith("/")) continue;
      remaining -= bytes.length;
      if (remaining < 0) reject(part, "总解压容量超限");
      const shape = part.replace(/\/[^/]+\.(?:png|jpe?g)$/i, "/IMAGE").replace(/\d+/g, "#");
      if (!layoutParts.has((nested ? "nested:" : "") + shape)) reject(part, "部件类型");
      if (shape.endsWith("/IMAGE")) { sniffImage(bytes); continue; }
      if (part.endsWith(".xlsx") && !nested) {
        scan(openZip(bytes), true);
        continue;
      }
      const document = xml(bytes);
      if (/<\?(?!xml(?:\s|\?>))/iu.test(decoder.decode(bytes))) reject(part, "XML 处理指令");
      for (const el of Array.from(document.getElementsByTagName("*"))) {
        const element = layoutNamespaces[el.namespaceURI ?? ""] + ":" + el.localName;
        if (!Object.hasOwn(layoutElements, element)) reject(part, el.tagName);
        const attributes = layoutElements[element]!.split(" ");
        for (const attribute of Array.from(el.attributes)) {
          if (attribute.namespaceURI === "http://www.w3.org/2000/xmlns/") continue;
          if (el.localName === "t" && attribute.namespaceURI === "http://www.w3.org/XML/1998/namespace" && attribute.localName === "space" && (attribute.value === "preserve" || attribute.value === "default")) continue;
          const key = attribute.namespaceURI ? layoutNamespaces[attribute.namespaceURI] + ":" + attribute.localName : attribute.name;
          if (!attributes.includes(key)) reject(part, el.tagName + "@" + attribute.name);
        }
        if (element === "w:fldSimple" && el.getAttributeNS(NS.w,"instr")?.trim() !== "PAGE") reject(part,"仅核准页码域");
        if (el.localName === "Relationship") {
          const sourcePart = part === "_rels/.rels" ? "" : posix.join(posix.dirname(posix.dirname(part)), posix.basename(part, ".rels"));
          const target = targetPart(sourcePart, el);
          if (!layoutRelations.has(el.getAttribute("Type") ?? "") || !target || !archive[target])
            reject(part, "只允许已核准的包内关系");
        }
        if ((el.localName === "Override" || el.localName === "Default") && !layoutContentTypes.has(el.getAttribute("ContentType") ?? ""))
          reject(part, "内容类型");
        if (el.localName === "graphicData" && !layoutGraphicTypes.has(el.getAttribute("uri") ?? "")) reject(part, "图形类型");
        if (el.localName === "fld" && !layoutFieldTypes.has(el.getAttribute("type") ?? "")) reject(part, "动态域");
        if (el.localName === "f" && (nested || !/^([A-Za-z_][A-Za-z0-9_ ]*|'[^'!\[\]]+')!\$?[A-Z]{1,3}\$?[1-9]\d{0,6}(:\$?[A-Z]{1,3}\$?[1-9]\d{0,6})?$/.test(el.textContent ?? "")))
          reject(part, "图表仅允许内部数据区域");
      }
    }
  };
  scan(parts, false);
}
export function readDocumentResource(input: DocumentInput, part: string): { bytes: Uint8Array; contentType: string; digest: string } {
  const model = modelOf(input), ref = [...model.refs.values()].find(item => item.mediaPart === part);
  if (!ref?.object.resource || !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(ref.object.resource.contentType)) unsupported("资源不是可直接显示的内嵌图片");
  return { bytes: model.parts[part]!, contentType: ref.object.resource.contentType, digest: sha(model.parts[part]!) };
}
function checkedRef(model: Model, change: DocumentChange): Ref {
  if (!record(change) || typeof change.type !== "string" || !record(change.anchor)) invalid("修改动作缺少结构锚点");
  const anchor = change.anchor;
  if (anchor.revision !== model.input.revision || anchor.digest !== model.input.digest) fail("REVISION_CONFLICT", "修改锚点不属于当前源版本");
  const ref = model.refs.get(`${anchor.part}\0${anchor.objectId}`);
  if (!ref || ref.object.anchor.expectedValueDigest !== anchor.expectedValueDigest) fail("ANCHOR_MISMATCH", "修改锚点或原值不匹配");
  if (!ref.object.editable.includes(change.type)) unsupported("对象不支持指定的修改操作");
  return ref;
}
function inlineText(value: unknown) { const text = safeText(value); if (/[\r\n\t]/u.test(text)) unsupported("段落内修改不支持新增换行或制表符"); return text; }
function textBoundary(value: string, offset: number) { return !(offset > 0 && offset < value.length && value.charCodeAt(offset - 1) >= 0xd800 && value.charCodeAt(offset - 1) <= 0xdbff && value.charCodeAt(offset) >= 0xdc00 && value.charCodeAt(offset) <= 0xdfff); }
function replaceText(model: Model, ref: Ref, change: Extract<DocumentChange, { type: "set_text" | "replace_text" }>) {
  const element = ref.element!;
  const ns = model.inspection.capabilities.format === "docx" ? NS.w : NS.a;
  if (!editableText(element, ns)) unsupported("含域、修订或复杂对象的文字不能修改");
  const nodes = descendants(element, ns, "t"), current = nodes.map(node => node.textContent ?? "").join(""), replacement = inlineText(change.text);
  const start = change.type === "set_text" ? 0 : change.start, end = change.type === "set_text" ? current.length : change.end;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > current.length) invalid("文字修改范围无效");
  if (!textBoundary(current, start) || !textBoundary(current, end)) invalid("文字修改范围拆分了Unicode字符");
  if (change.type === "replace_text" && current.slice(start, end) !== change.expectedText) fail("ANCHOR_MISMATCH", "文字修改范围的原内容不匹配");
  if (current.slice(start, end) === replacement) return;
  if (start === end) {
    let offset = 0;
    const node = nodes.find(item => { const next = offset + (item.textContent?.length ?? 0); if (start <= next) return true; offset = next; return false; });
    if (!node) invalid("文字插入位置无效");
    const text = node.textContent ?? ""; node.textContent = text.slice(0, start - offset) + replacement + text.slice(start - offset); node.setAttributeNS(NS.xml, "xml:space", "preserve");
  } else {
    let offset = 0;
    const ranges = nodes.map(node => { const text = node.textContent ?? "", from = offset; offset += text.length; return { node, text, from, to: offset }; }).filter(item => item.to > start && item.from < end);
    let used = 0;
    ranges.forEach((item, index) => {
      const from = Math.max(0, start - item.from), to = Math.min(item.text.length, end - item.from);
      let available = index === ranges.length - 1 ? replacement.length - used : Math.min(to - from, replacement.length - used);
      if (!textBoundary(replacement, used + available)) available--;
      item.node.textContent = item.text.slice(0, from) + replacement.slice(used, used + available) + item.text.slice(to); used += available; item.node.setAttributeNS(NS.xml, "xml:space", "preserve");
    });
  }
  mark(model, ref.object.anchor.part);
}
function sniffImage(bytes: Uint8Array) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > DOCUMENT_LIMITS.maxPartBytes) fail("FILE_LIMIT_EXCEEDED", "图片内容为空或超过限制");
  const signature = Buffer.from(bytes.subarray(0, 12));
  if (signature.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    if (bytes.length < 33 || Buffer.from(bytes.subarray(12, 16)).toString("ascii") !== "IHDR") invalid("PNG结构无效");
    const width = new DataView(bytes.buffer, bytes.byteOffset).getUint32(16), height = new DataView(bytes.buffer, bytes.byteOffset).getUint32(20);
    if (!width || !height || width * height > 40_000_000) fail("FILE_LIMIT_EXCEEDED", "图片像素超过限制");
    const depth = bytes[24]!, color = bytes[25]!, channelCount: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }, channels = channelCount[color];
    if (!channels || ![1, 2, 4, 8, 16].includes(depth) || (color === 3 && depth === 16) || ([2, 4, 6].includes(color) && depth < 8) || bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] !== 0) unsupported("不支持此PNG编码或交错方式");
    const scanline = Math.ceil(width * channels * depth / 8) + 1, rawSize = scanline * height;
    if (rawSize > DOCUMENT_LIMITS.maxExpandedBytes) fail("FILE_LIMIT_EXCEEDED", "图片解码容量超过限制");
    let offset = 8, ended = false, palette = false; const compressed: Uint8Array[] = [];
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    while (offset + 12 <= bytes.length) {
      const size = view.getUint32(offset), end = offset + 12 + size; if (end > bytes.length) invalid("PNG区块越界");
      const type = Buffer.from(bytes.subarray(offset + 4, offset + 8)).toString("ascii");
      if (crc32(bytes.subarray(offset + 4, offset + 8 + size)) !== view.getUint32(offset + 8 + size)) invalid("PNG区块校验失败");
      if (type === "IHDR" && (offset !== 8 || size !== 13)) invalid("PNG头无效");
      if (type === "PLTE") palette = true;
      if (type === "IDAT") compressed.push(bytes.subarray(offset + 8, offset + 8 + size));
      if (type === "IEND") { if (size || end !== bytes.length) invalid("PNG末尾无效"); ended = true; break; }
      offset = end;
    }
    if (!ended || !compressed.length || (color === 3 && !palette)) invalid("PNG缺少图像数据");
    let raw: Uint8Array; try { raw = inflateSync(Buffer.concat(compressed), { maxOutputLength: rawSize }); } catch { return invalid("PNG图像数据解码失败"); }
    if (raw.length !== rawSize) invalid("PNG图像数据长度无效");
    for (let row = 0; row < height; row++) if (raw[row * scanline]! > 4) invalid("PNG行过滤器无效");
    return { mime: "image/png" as const, width, height };
  }
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[bytes.length - 2] === 255 && bytes[bytes.length - 1] === 217) {
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 255) invalid("JPEG标记无效"); const marker = bytes[offset + 1]!;
      if (marker === 255) { offset++; continue; }
      const size = (bytes[offset + 2]! << 8) | bytes[offset + 3]!; if (size < 2 || offset + 2 + size > bytes.length) invalid("JPEG部件无效");
      if ([192, 193, 194].includes(marker)) { const height = (bytes[offset + 5]! << 8) | bytes[offset + 6]!, width = (bytes[offset + 7]! << 8) | bytes[offset + 8]!; if (size < 8 || !width || !height || width * height > 40_000_000) fail("FILE_LIMIT_EXCEEDED", "图片像素超过限制"); return { mime: "image/jpeg" as const, width, height }; }
      if (marker === 218 || marker === 217) break; offset += size + 2;
    }
  }
  return unsupported("图片替换仅支持有效PNG或JPEG");
}
function replaceImage(model: Model, ref: Ref, change: Extract<DocumentChange, { type: "replace_image" }>) {
  const image = sniffImage(change.bytes), mime = image.mime;
  if (mime !== change.contentType || mime !== ref.object.resource?.contentType || !ref.mediaPart || !ref.relationship) unsupported("图片替换必须保持现有图片类型");
  const geometry = ref.object.geometry;
  const bytes = model.inspection.structure.format === "pptx" && geometry
    ? fitPicture(change.bytes, image, geometry, ref.object.crop, DOCUMENT_LIMITS)
    : change.bytes;
  if (sha(bytes) === sha(model.parts[ref.mediaPart]!)) return;
  const part = ref.object.anchor.part, relations = relationshipsPart(part), relationId = ref.relationship.getAttribute("Id")!;
  const refCount = descendants(doc(model, part), NS.a, "blip").filter(item => item.getAttributeNS(NS.r, "embed") === relationId).length;
  const relationReferences = Object.keys(model.parts).filter(name => name.endsWith(".rels")).flatMap(name => {
    const source = name === "_rels/.rels" ? "" : posix.join(posix.dirname(posix.dirname(name)), posix.basename(name, ".rels"));
    return descendants(doc(model, name), NS.rel, "Relationship").filter(item => targetPart(source, item) === ref.mediaPart);
  }).length;
  if (refCount === 1 && relationReferences === 1) { model.parts[ref.mediaPart] = new Uint8Array(bytes); mark(model, ref.mediaPart); return; }
  const media = posix.join(posix.dirname(ref.mediaPart), `cilai-${randomUUID()}${posix.extname(ref.mediaPart)}`), newId = `rCilai${randomUUID().replaceAll("-", "")}`;
  model.parts[media] = new Uint8Array(bytes); mark(model, media);
  const relDoc = doc(model, relations), rel = ref.relationship.cloneNode(true) as Element; rel.setAttribute("Id", newId); rel.setAttribute("Target", posix.relative(posix.dirname(part), media)); relDoc.documentElement!.appendChild(rel); mark(model, relations);
  first(ref.element!, NS.a, "blip")!.setAttributeNS(NS.r, "r:embed", newId); mark(model, part);
  const types = doc(model, "[Content_Types].xml"), override = types.createElementNS(NS.ct, "Override"); override.setAttribute("PartName", `/${media}`); override.setAttribute("ContentType", mime); types.documentElement!.appendChild(override); mark(model, "[Content_Types].xml");
}
function setShape(model: Model, ref: Ref, change: Extract<DocumentChange, { type: "set_shape" }>) {
  const shape = ref.element!, spPr = child(shape, NS.p, "spPr"), transform = spPr && child(spPr, NS.a, "xfrm");
  if (!spPr || !transform || !child(spPr, NS.a, "prstGeom")) unsupported("仅支持带显式坐标的常用形状");
  let changed = false;
  if (change.geometry !== undefined) {
    if (!record(change.geometry) || Object.keys(change.geometry).some(key => !["x", "y", "width", "height"].includes(key))) invalid("形状坐标属性无效");
    for (const [key, value] of Object.entries(change.geometry)) {
      if (!Number.isSafeInteger(value) || Math.abs(value) > 1_000_000_000 || (["width", "height"].includes(key) && value <= 0)) invalid("形状坐标超出范围");
      const target = child(transform, NS.a, ["x", "y"].includes(key) ? "off" : "ext"); if (!target) unsupported("形状坐标结构不支持修改");
      const attribute = key === "width" ? "cx" : key === "height" ? "cy" : key;
      if (target.getAttribute(attribute) !== String(value)) { target.setAttribute(attribute, String(value)); changed = true; }
    }
  }
  if (change.fill !== undefined) {
    if (typeof change.fill !== "string" || !/^[a-f0-9]{6}$/i.test(change.fill)) invalid("填充色必须是六位RGB颜色");
    if (elements(spPr).some(item => ["gradFill", "blipFill", "pattFill", "grpFill"].includes(item.localName ?? ""))) unsupported("复杂填充不支持直接替换");
    const solid = child(spPr, NS.a, "solidFill");
    if (solid && elements(solid).length && (!child(solid, NS.a, "srgbClr") || elements(child(solid, NS.a, "srgbClr")!).length)) unsupported("主题色或带变换填充不支持修改");
    if (child(solid ?? spPr, NS.a, "srgbClr")?.getAttribute("val") !== change.fill.toUpperCase()) {
      const document = shape.ownerDocument!, replacement = document.createElementNS(NS.a, "a:solidFill"), color = document.createElementNS(NS.a, "a:srgbClr"); color.setAttribute("val", change.fill.toUpperCase()); replacement.appendChild(color);
      const original = solid ?? child(spPr, NS.a, "noFill"); if (original) spPr.replaceChild(replacement, original); else spPr.insertBefore(replacement, child(spPr, NS.a, "ln") ?? child(spPr, NS.a, "effectLst") ?? child(spPr, NS.a, "extLst") ?? null); changed = true;
    }
  }
  if (!change.geometry && change.fill === undefined) invalid("形状修改不能为空");
  if (changed) mark(model, ref.object.anchor.part);
}
function checkAddress(address: string): { column: number; row: number } {
  const match = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/.exec(address); if (!match) invalid("单元格地址无效");
  let column = 0; for (const char of match[1]!) column = column * 26 + char.charCodeAt(0) - 64;
  const row = Number(match[2]); if (column > 16384 || row > 1048576) invalid("单元格地址超过工作表范围"); return { column, row };
}
function createCell(sheet: Element, address: string): Element {
  const document = sheet.ownerDocument!, coordinate = checkAddress(address), data = child(sheet, NS.s, "sheetData"); if (!data) invalid("工作表缺少单元格数据");
  let row = elements(data).find(item => is(item, NS.s, "row") && Number(item.getAttribute("r")) === coordinate.row);
  if (!row) { row = document.createElementNS(NS.s, "row"); row.setAttribute("r", String(coordinate.row)); data.insertBefore(row, elements(data).find(item => Number(item.getAttribute("r")) > coordinate.row) ?? null); }
  let cell = elements(row).find(item => is(item, NS.s, "c") && item.getAttribute("r") === address);
  if (!cell) { cell = document.createElementNS(NS.s, "c"); cell.setAttribute("r", address); row.insertBefore(cell, elements(row).find(item => is(item, NS.s, "c") && checkAddress(item.getAttribute("r") ?? "").column > coordinate.column) ?? null); }
  const spans = row.getAttribute("spans"); if (spans) row.removeAttribute("spans");
  const dimension = child(sheet, NS.s, "dimension"); if (dimension) sheet.removeChild(dimension);
  return cell;
}
function setCell(model: Model, ref: Ref, change: Extract<DocumentChange, { type: "set_cell" }>) {
  const part = ref.object.anchor.part, sheet = doc(model, part).documentElement!;
  const address = ref.object.kind === "cell" ? ref.object.address! : change.address;
  if (!address || (ref.object.kind === "cell" && change.address !== undefined && change.address !== address)) invalid("单元格地址与锚点不一致"); checkAddress(address);
  const existing = descendants(sheet, NS.s, "c").find(item => item.getAttribute("r") === address);
  if (first(sheet, NS.s, "sheetProtection") || (existing && child(existing, NS.s, "f")?.hasAttribute("t"))) unsupported("受保护工作表或数组/共享公式不能修改");
  const coordinate = checkAddress(address);
  const inRange = (range: string) => { const bounds = range.split(":"), from = checkAddress(bounds[0] ?? ""), to = checkAddress(bounds[1] ?? bounds[0] ?? ""); return coordinate.row >= from.row && coordinate.row <= to.row && coordinate.column >= from.column && coordinate.column <= to.column; };
  for (const formula of descendants(sheet, NS.s, "f")) { const range = formula.getAttribute("ref"); if (range && formula.hasAttribute("t") && inRange(range)) unsupported("数组、共享或数据表公式覆盖范围不能修改"); }
  for (const merged of descendants(sheet, NS.s, "mergeCell")) { const range = merged.getAttribute("ref") ?? ""; if (inRange(range) && range.split(":")[0] !== address) unsupported("合并单元格仅允许修改左上角单元格"); }
  if (change.formula !== undefined && Object.hasOwn(change, "value")) invalid("公式与值不能同时写入");
  if (change.formula === undefined && !Object.hasOwn(change, "value")) invalid("单元格修改必须提供值或公式");
  if (change.formula !== undefined) {
    safeText(change.formula); if (!change.formula.length || change.formula.length > 8192 || /[\r\n\u0000]/.test(change.formula) || change.formula.startsWith("=")) invalid("公式必须是不带等号的表达式");
    if (/[\[\]|]/u.test(change.formula) || /(?:^|[^A-Z_])(?:WEBSERVICE|RTD|HYPERLINK|IMAGE)\s*\(/i.test(change.formula)) unsupported("首版不支持新增外部数据或主动网络公式");
    if (existing && child(existing, NS.s, "f")?.textContent === change.formula) return;
  } else {
    const value = change.value;
    if (value !== null && typeof value !== "string" && typeof value !== "boolean" && (typeof value !== "number" || !Number.isFinite(value))) invalid("单元格值类型无效");
    if (typeof value === "string") safeText(value);
    if (existing && !child(existing, NS.s, "f") && cellValue(model, existing) === value) return;
    if (!existing && value === null) return;
  }
  const cell = existing ?? createCell(sheet, address), document = cell.ownerDocument!;
  for (const item of elements(cell).filter(item => item.namespaceURI === NS.s && ["f", "v", "is"].includes(item.localName ?? ""))) cell.removeChild(item);
  cell.removeAttribute("t"); const before = child(cell, NS.s, "extLst") ?? null;
  if (change.formula !== undefined) { const formula = document.createElementNS(NS.s, "f"); formula.textContent = change.formula; cell.insertBefore(formula, before); }
  else if (typeof change.value === "string") { cell.setAttribute("t", "inlineStr"); const value = document.createElementNS(NS.s, "is"), text = document.createElementNS(NS.s, "t"); text.setAttributeNS(NS.xml, "xml:space", "preserve"); text.textContent = change.value; value.appendChild(text); cell.insertBefore(value, before); }
  else if (change.value !== null) { if (typeof change.value === "boolean") cell.setAttribute("t", "b"); const value = document.createElementNS(NS.s, "v"); value.textContent = typeof change.value === "boolean" ? change.value ? "1" : "0" : String(change.value); cell.insertBefore(value, before); }
  mark(model, part);
}
function invalidateCalculations(model: Model) {
  let formulas = false;
  for (const part of Object.keys(model.parts).filter(name => /^xl\/worksheets\/[^/]+\.xml$/.test(name))) {
    const sheet = doc(model, part);
    for (const cell of descendants(sheet, NS.s, "c")) {
      if (!child(cell, NS.s, "f")) continue; formulas = true;
      const value = child(cell, NS.s, "v"); if (value) { cell.removeChild(value); mark(model, part); }
    }
  }
  if (!formulas) return;
  const main = doc(model, "xl/workbook.xml"), root = main.documentElement!;
  let calculation = child(root, NS.s, "calcPr");
  if (!calculation) { calculation = main.createElementNS(NS.s, "calcPr"); const successors = ["oleSize", "customWorkbookViews", "pivotCaches", "smartTagPr", "smartTagTypes", "webPublishing", "fileRecoveryPr", "webPublishObjects", "extLst"]; root.insertBefore(calculation, elements(root).find(item => successors.includes(item.localName ?? "")) ?? null); }
  calculation.setAttribute("fullCalcOnLoad", "1"); calculation.setAttribute("forceFullCalc", "1"); calculation.setAttribute("calcMode", "auto"); mark(model, "xl/workbook.xml");
  const relsPart = "xl/_rels/workbook.xml.rels", rels = doc(model, relsPart);
  for (const relation of descendants(rels, NS.rel, "Relationship").filter(item => item.getAttribute("Type")?.endsWith("/calcChain"))) {
    const target = targetPart("xl/workbook.xml", relation); if (!target) invalid("计算链引用无效"); model.deleted.add(target); relation.parentNode!.removeChild(relation); mark(model, relsPart);
    const types = doc(model, "[Content_Types].xml"); for (const item of descendants(types, NS.ct, "Override").filter(item => item.getAttribute("PartName") === `/${target}`)) item.parentNode!.removeChild(item); mark(model, "[Content_Types].xml");
  }
}
function setMind(model: Model, ref: Ref, change: Extract<DocumentChange, { type: "set_topic_title" | "set_topic_notes" | "add_topic" }>) {
  const text = safeText(change.text), part = ref.object.anchor.part;
  if (ref.topic) {
    const topic = ref.topic;
    if (change.type === "set_topic_title") { if (topic.title === text) return; topic.title = text; }
    if (change.type === "set_topic_notes") { const notes = record(topic.notes) ? topic.notes : {}; if (Object.keys(notes).some(key => key !== "plain")) unsupported("富文本备注不能改为纯文本备注"); if (record(notes.plain) && notes.plain.content === text) return; topic.notes = { ...notes, plain: { ...(record(notes.plain) ? notes.plain : {}), content: text } }; }
    if (change.type === "add_topic") { const children = record(topic.children) ? topic.children : {}; const attached = children.attached ?? []; if (!Array.isArray(attached)) invalid("子主题集合无效"); attached.push({ id: randomUUID().replaceAll("-", ""), class: "topic", title: text }); children.attached = attached; topic.children = children; }
  } else {
    const topic = ref.element!, document = topic.ownerDocument!, ns = topic.namespaceURI!;
    const ensure = (parent: Element, name: string) => { let element = child(parent, ns, name); if (!element) { element = document.createElementNS(ns, topic.prefix ? `${topic.prefix}:${name}` : name); parent.appendChild(element); } return element; };
    if (change.type === "set_topic_title") { const title = child(topic, ns, "title"); if (title?.textContent === text) return; ensure(topic, "title").textContent = text; }
    if (change.type === "set_topic_notes") { const notes = child(topic, ns, "notes"); if (notes && elements(notes).some(item => item.localName !== "plain")) unsupported("富文本备注不能改为纯文本备注"); if (notes && child(notes, ns, "plain")?.textContent === text) return; ensure(ensure(topic, "notes"), "plain").textContent = text; }
    if (change.type === "add_topic") { const children = ensure(topic, "children"); let topics = elements(children).find(item => is(item, ns, "topics") && item.getAttribute("type") === "attached"); if (!topics) { topics = document.createElementNS(ns, "topics"); topics.setAttribute("type", "attached"); children.appendChild(topics); } const newTopic = document.createElementNS(ns, "topic"); newTopic.setAttribute("id", randomUUID().replaceAll("-", "")); topics.appendChild(newTopic); ensure(newTopic, "title").textContent = text; }
  }
  mark(model, part);
}
export function editDocument(input: DocumentInput & { changes: DocumentChange[] }): { bytes: Uint8Array; summary: string; calculationState?: "required"; changedParts: string[]; unchanged: boolean } {
  if (!Array.isArray(input.changes) || !input.changes.length || input.changes.length > DOCUMENT_LIMITS.maxChanges) invalid("修改动作数量无效");
  const model = modelOf(input), refs = input.changes.map(change => checkedRef(model, change));
  input.changes.forEach((change, index) => {
    const ref = refs[index]!;
    if (change.type === "set_text" || change.type === "replace_text") replaceText(model, ref, change);
    else if (change.type === "track_text" || change.type === "add_comment") reviewText(model,ref,change);
    else if (change.type === "accept_revision" || change.type === "reject_revision") decideRevision(model,ref,change);
    else if (change.type === "set_chart_point") setChartPoint(model,ref,change);
    else if (change.type === "set_slide_notes") setSlideNotes(model,ref,change);
    else if (change.type === "replace_image") replaceImage(model, ref, change);
    else if (change.type === "set_shape") setShape(model, ref, change);
    else if (change.type === "set_cell") setCell(model, ref, change);
    else if (change.type === "set_topic_title" || change.type === "set_topic_notes" || change.type === "add_topic") setMind(model, ref, change);
  });
  if (!model.dirty.size) return { bytes: input.bytes, summary: "内容未变化", changedParts: [], unchanged: true };
  if (model.inspection.capabilities.format === "xlsx") invalidateCalculations(model);
  for (const part of model.dirty) { if (model.docs.has(part)) model.parts[part] = encoder.encode(serialize(model.docs.get(part)!)); else if (part === "content.json") model.parts[part] = encoder.encode(JSON.stringify(model.json)); }
  for (const part of model.deleted) delete model.parts[part];
  const bytes = zipSync(model.parts, { level: 6 });
  const output = modelOf({ ...input, bytes, digest: sha(bytes) });
  return { bytes, summary: `完成 ${input.changes.length} 项内容修改`, ...(output.inspection.structure.calculationState ? { calculationState: output.inspection.structure.calculationState } : {}), changedParts: [...new Set([...model.dirty, ...model.deleted])].sort(), unchanged: false };
}
