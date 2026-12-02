import { fillTemplate } from "./template.mjs";
import { generateOffice, sha256 } from "./generate.mjs";
import { calculateWorkbook, runOfficeEngine } from "./calculate.mjs";
import { inspectDocument, editDocument, assertRenderableCandidate } from "./document-formats.ts";

export async function transformOffice(request, engines = {}) {
  if (request.render && request.calculate)
    throw new Error("请为对应文件选择分页或工作簿重算");
  if (request.action === "create") {
    const bytes = await generateOffice(request.spec);
    const digest = sha256(bytes);
    const name = "candidate." + request.spec.format;
    return finish({ bytes, digest }, name, request, engines);
  }
  const { name, revision, digest } = request;
  const bytes = Buffer.from(request.contentBase64, "base64");
  if (bytes.length > 32 * 1024 * 1024 || !/\.(docx|xlsx|pptx)$/i.test(name))
    throw new Error("Office 文件超出支持范围");
  const input = { name, revision, digest, bytes, reviewAuthor: request.reviewAuthor };
  if (request.action === "read") {
    const { structure, capabilities } = inspectDocument(input);
    const offset = request.offset ?? 0,
      limit = request.limit ?? 50;
    if (
      !Number.isInteger(offset) ||
      offset < 0 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 200
    )
      throw new Error("读取范围无效");
    let objects = structure.objects;
    if (request.parentAnchor) {
      const parent = objects.find((o) =>
        ["revision", "digest", "part", "objectId", "expectedValueDigest"].every(
          (key) => o.anchor[key] === request.parentAnchor[key],
        ),
      );
      if (!parent) throw new Error("页或工作表版本已变化");
      objects = parent.children ?? [];
    }
    const page = objects.slice(offset, offset + limit).map((item) => {
      const { children, ...rest } = item;
      return children ? { ...rest, childCount: children.length } : rest;
    });
    return {
      name,
      revision,
      digest,
      capabilities,
      objects: page,
      total: objects.length,
      offset,
      calculationState: structure.calculationState,
    };
  }
  if (request.action === "template" && request.manifest)
    return finish(
      fillTemplate(input, request.manifest, request.values),
      name,
      request,
      engines,
    );
  if (request.action !== "edit" && request.action !== "template")
    throw new Error("未知文档操作");
  if (
    !Array.isArray(request.changes) ||
    !request.changes.length ||
    request.changes.length > 100
  )
    throw new Error("文档修改范围无效");
  const changes = request.changes.map((change) => {
    if (change.type === "replace_image") {
      const data = Buffer.from(change.base64 ?? "", "base64");
      if (data.length > 6 * 1024 * 1024 || !data.length)
        throw new Error("替换图片内容无效");
      return {
        type: change.type,
        anchor: change.anchor,
        bytes: data,
        contentType: change.contentType,
      };
    }
    if (
      !["set_text", "replace_text", "track_text", "add_comment", "accept_revision", "reject_revision", "set_slide_notes", "set_chart_point", "set_cell", "set_shape"].includes(
        change.type,
      )
    )
      throw new Error("Office 对象不支持该修改");
    return change;
  });
  const result = editDocument({ ...input, changes });
  return finish(
    { ...result, digest: sha256(result.bytes) },
    name,
    request,
    engines,
  );
}

async function finish(result, name, request, engines) {
  if (request.calculate) {
    if (!name.toLowerCase().endsWith(".xlsx"))
      throw new Error("只有 Excel 工作簿支持重算");
    const checked = await calculateWorkbook(
      { name, bytes: result.bytes, digest: result.digest, revision: 1 },
      engines,
    );
    const { calculationState, ...metadata } = result;
    return {
      ...metadata,
      ...checked,
      calculationState: "verified",
      engine: checked.engine ?? null,
    };
  }
  if (request.render) {
    const rendered = await renderCandidate({ name, bytes: result.bytes, digest: result.digest, revision: 1 }, engines, request.action !== "create");
    return { ...result, rendered };
  }
  return result;
}

export async function renderCandidate(input, engines, inspect = true) {
  const ext = input.name.split(".").pop().toLowerCase();
  if (!["docx", "pptx"].includes(ext)) throw new Error("只有 Word 和 PPT 支持分页");
  if (inspect) assertRenderableCandidate(input);
  const { pdf, engine } = await runOfficeEngine(input.bytes, ext, engines, {
    action: "pdf", filter: ext === "docx" ? "writer_pdf_Export" : "impress_pdf_Export",
  });
  const pages = (pdf.toString("latin1").match(/\/Type\s*\/Page\b/g) ?? []).length;
  if (!pages) throw new Error("无法核对 PDF 页数");
  return { pages, engine, pdfDigest: sha256(pdf), sourceDigest: input.digest };
}
