import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DOMParser, XMLSerializer } from "@xmldom/xmldom";
import ExcelJS from "exceljs";
import { unzipSync, zipSync } from "fflate";
import { inspectDocument } from "./document-formats.ts";
import { assertFormula, sha256 } from "./generate.mjs";
const exec = promisify(execFile);
const ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const enc = new TextEncoder();
const parse = (bytes) =>
  new DOMParser().parseFromString(
    new TextDecoder().decode(bytes),
    "application/xml",
  );
const serialize = (xml) =>
  enc.encode(new XMLSerializer().serializeToString(xml));

async function identifyEngine(executable) {
  const { stdout } = await exec(executable, ["--version"], {
    timeout: 10000,
    maxBuffer: 2048,
    windowsHide: true,
  });
  const match = /^LibreOffice (\d+\.\d+\.\d+\.\d+)\b/.exec(stdout.trim());
  if (!match || match[1] !== "26.2.7.3")
    throw new Error("办公引擎版本与本期已核准版本 26.2.7.3 不一致");
  return "LibreOffice " + match[1];
}
// 仅在引擎返回错误后检查单格引用链，可以区分循环引用与普通的数值错误。
function circularCellReference(cells, sheet, address) {
  const seen = new Set();
  while (true) {
    const key = JSON.stringify([sheet.toLowerCase(), address]);
    if (seen.has(key)) return true;
    seen.add(key);
    const formula = cells.get(key);
    if (typeof formula !== "string") return false;
    const ref = /^(?:(?:'((?:[^']|'')+)'|([\p{L}_][\p{L}\p{N}_.]*))!)?\$?([A-Z]{1,3})\$?([1-9]\d*)$/iu.exec(formula.trim());
    if (!ref) return false;
    sheet = ref[1]?.replaceAll("''", "'") ?? ref[2] ?? sheet;
    address = ref[3].toUpperCase() + ref[4];
  }
}
export async function runOfficeEngine(bytes, extension, engines, job) {
  if (!engines?.soffice || !path.isAbsolute(engines.soffice))
    throw new Error("尚未配置受管 LibreOffice 组件");
  engines.signal?.throwIfAborted();
  const version = await identifyEngine(engines.soffice);
  const dir = await mkdtemp(path.join(tmpdir(), "cilai-office-"));
  try {
    const source = path.join(dir, "candidate." + extension),
      out = path.join(dir, "out");
    await mkdir(out);
    await writeFile(source, bytes, { mode: 0o600 });
    const filter =
      job.action === "pdf"
        ? "pdf:" + job.filter
        : "xlsx:Calc MS Excel 2007 XML";
    const env = {
      SAL_USE_VCLPLUGIN: "svp",
      HOME: dir,
      TMPDIR: dir,
      TMP: dir,
      TEMP: dir,
      PATH: path.dirname(engines.soffice),
      LANG: "en_US.UTF-8",
      ...(process.platform === "win32"
        ? { SystemRoot: process.env.SystemRoot }
        : {}),
    };
    await exec(
      engines.soffice,
      [
        "-env:UserInstallation=" +
          pathToFileURL(path.join(dir, "profile")).href,
        "--headless",
        "--nologo",
        "--norestore",
        "--nodefault",
        "--nofirststartwizard",
        "--convert-to",
        filter,
        "--outdir",
        out,
        source,
      ],
      {
        cwd: dir,
        env,
        signal: engines.signal,
        timeout: 55000,
        maxBuffer: 65536,
        windowsHide: true,
      },
    );
    const result = await readFile(
      path.join(out, "candidate." + (job.action === "pdf" ? "pdf" : "xlsx")),
    );
    if (result.length > 32 * 1024 * 1024) throw new Error("输出文件超过上限");
    if (job.action === "pdf") {
      if (!result.subarray(0, 5).equals(Buffer.from("%PDF-")))
        throw new Error("分页渲染失败");
      return { pdf: result, engine: version };
    }
    const readback = new ExcelJS.Workbook();
    await readback.xlsx.load(result);
    const formulas = new Map(job.targets.map(target => [JSON.stringify([target.sheet.toLowerCase(), target.address]), target.formula]));
    const values = job.targets.map((target) => {
      const cell = readback.getWorksheet(target.sheet)?.getCell(target.address);
      const result = cell?.result;
      if (
        !cell?.formula ||
        !["number", "string", "boolean"].includes(typeof result) ||
        (typeof result === "number" && !Number.isFinite(result))
      ) {
        let reason = result?.error ?? "缺少有效结果";
        if (reason === "#DIV/0!") reason += "（除零）";
        else if (circularCellReference(formulas, target.sheet, target.address)) reason += "（循环引用）";
        throw new Error(target.sheet + "!" + target.address + " 计算错误 " + reason);
      }
      return { sheet: target.sheet, address: target.address, part: target.part, value: result };
    });
    return { values, engine: version };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
export async function calculateWorkbook(input, engines) {
  const sheets = inspectDocument(input).structure.objects;
  const book = new ExcelJS.Workbook(),
    targets = [];
  for (const sheet of sheets) {
    const scratch = book.addWorksheet(sheet.name);
    for (const cell of sheet.children ?? []) {
      const target = scratch.getCell(cell.address);
      if (cell.formula !== undefined) {
        if (!cell.editable.includes("set_cell"))
          throw new Error(
            sheet.name + "!" + cell.address + " 含受保护或复杂公式",
          );
        assertFormula(cell.formula, sheet.name + "!" + cell.address);
        target.value = { formula: cell.formula };
        targets.push({
          sheet: sheet.name,
          address: cell.address,
          part: cell.anchor.part,
          formula: cell.formula,
        });
      } else target.value = cell.value;
    }
  }
  if (!targets.length)
    return { bytes: input.bytes, values: [], digest: input.digest };
  // Use a cache-free projection. Request a complete automatic calculation on load, including cross-sheet dependencies.
  const projection = unzipSync(new Uint8Array(await book.xlsx.writeBuffer()));
  const config = parse(projection["xl/workbook.xml"]);
  let flags = config.getElementsByTagNameNS(ns, "calcPr")[0];
  if (!flags) {
    flags = config.createElementNS(ns, "calcPr");
    config.documentElement.appendChild(flags);
  }
  for (const [key, value] of Object.entries({
    calcMode: "auto",
    calcId: "0",
    fullCalcOnLoad: "1",
    forceFullCalc: "1",
    iterate: "0",
  }))
    flags.setAttribute(key, value);
  projection["xl/workbook.xml"] = serialize(config);
  const scratch = Buffer.from(zipSync(projection));
  const { values, engine } = await runOfficeEngine(scratch, "xlsx", engines, {
    action: "calculate",
    targets,
  });
  if (values.length !== targets.length) throw new Error("公式结果数量不匹配");
  const parts = unzipSync(input.bytes),
    byPart = new Map();
  for (const [index, cell] of values.entries()) {
    const target = targets[index];
    if (
      target.part !== cell.part ||
      target.address !== cell.address ||
      target.sheet !== cell.sheet ||
      !["number", "string", "boolean"].includes(typeof cell.value)
    )
      throw new Error("公式结果定位失败");
    if (!byPart.has(cell.part)) {
      const xml = parse(parts[cell.part]);
      byPart.set(cell.part, {
        xml,
        cells: new Map(
          Array.from(xml.getElementsByTagNameNS(ns, "c"), (c) => [
            c.getAttribute("r"),
            c,
          ]),
        ),
      });
    }
    const { xml, cells } = byPart.get(cell.part),
      node = cells.get(cell.address);
    const valueType =
      typeof cell.value === "number"
        ? "n"
        : typeof cell.value === "boolean"
          ? "b"
          : "str";
    node.setAttribute("t", valueType);
    let v = node.getElementsByTagNameNS(ns, "v")[0];
    if (!v) {
      v = xml.createElementNS(ns, "v");
      node.insertBefore(
        v,
        node.getElementsByTagNameNS(ns, "extLst")[0] ?? null,
      );
    }
    v.textContent =
      valueType === "b" ? (cell.value ? "1" : "0") : String(cell.value);
  }
  for (const [part, { xml }] of byPart) parts[part] = serialize(xml);
  const main = parse(parts["xl/workbook.xml"]);
  const calc = main.getElementsByTagNameNS(ns, "calcPr")[0];
  if (calc) {
    calc.setAttribute("fullCalcOnLoad", "0");
    calc.setAttribute("forceFullCalc", "0");
    parts["xl/workbook.xml"] = serialize(main);
  }
  const bytes = Buffer.from(zipSync(parts, { level: 6 })),
    digest = sha256(bytes);
  const verified = inspectDocument({ ...input, bytes, digest }).structure
    .objects;
  const cached = new Map(
    verified.flatMap((s) =>
      (s.children ?? [])
        .filter((c) => c.formula !== undefined)
        .map((c) => [s.name + "!" + c.address, c.cachedValue]),
    ),
  );
  if (
    cached.size !== values.length ||
    values.some((v) => cached.get(v.sheet + "!" + v.address) !== v.value)
  )
    throw new Error("写回的公式缓存与重算结果不一致");
  return {
    bytes,
    digest,
    engine,
    values: values.map(({ sheet, address, value }) => ({
      sheet,
      address,
      value,
    })),
  };
}
