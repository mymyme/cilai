import { createHash } from "node:crypto";
import Ajv from "ajv";
import {
  Document,
  Footer,
  FootnoteReferenceRun,
  Header,
  HeadingLevel,
  ImageRun,
  Packer,
  PageBreak,
  Paragraph,
  SimpleField,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from "docx";
import ExcelJS from "exceljs";
import PptxGenJS from "pptxgenjs";
import { officeSpecSchema } from "./contract.mjs";
import { inspectDocument } from "./document-formats.ts";

const checkSpec = new Ajv({ strict: false }).compile(officeSpecSchema);
export const sha256 = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");
const mimeFor = { "image/png": "png", "image/jpeg": "jpg" };
const limit = 32 * 1024 * 1024;

function imageBytes(image) {
  const data = Buffer.from(image.base64, "base64");
  if (
    data.toString("base64") !== image.base64 ||
    !(image.mime === "image/png"
      ? data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
      : data.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")))
  )
    throw new Error("图片类型或编码不匹配");
  return data;
}
function fitImage(image, maxWidth, maxHeight) {
  const bytes = imageBytes(image);
  let width = 0,
    height = 0;
  if (
    image.mime === "image/png" &&
    bytes.length >= 33 &&
    bytes.toString("ascii", 12, 16) === "IHDR"
  ) {
    width = bytes.readUInt32BE(16);
    height = bytes.readUInt32BE(20);
  } else if (image.mime === "image/jpeg") {
    for (let offset = 2; offset + 9 < bytes.length; ) {
      if (bytes[offset++] !== 255) break;
      while (bytes[offset] === 255) offset++;
      const marker = bytes[offset++];
      if (marker === 218 || marker === 217) break;
      const length = bytes.readUInt16BE(offset);
      if (length < 2 || offset + length > bytes.length) break;
      if ([192, 193, 194].includes(marker)) {
        height = bytes.readUInt16BE(offset + 3);
        width = bytes.readUInt16BE(offset + 5);
        break;
      }
      offset += length;
    }
  }
  if (!width || !height || width * height > 40000000)
    throw new Error("图片尺寸无效或超过处理上限");
  const scale = Math.min(maxWidth / width, maxHeight / height);
  return { width: width * scale, height: height * scale };
}
function validateTable(rows) {
  if (rows.some((row) => row.length !== rows[0].length))
    throw new Error("表格各行的列数必须一致");
}
function wordBlock(block, footnotes) {
  switch (block.type) {
    case "heading":
      return new Paragraph({
        text: block.text,
        heading: HeadingLevel["HEADING_" + (block.level ?? 1)],
      });
    case "paragraph":
      if (block.footnote !== undefined) {
        if (!block.footnote.trim()) throw Error("脚注正文为空");
        const id = Object.keys(footnotes).length + 1;
        footnotes[id] = {children: [new Paragraph(block.footnote)]};
        return new Paragraph({children: [new TextRun(block.text), new FootnoteReferenceRun(id)]});
      }
      return new Paragraph({ text: block.text });
    case "richParagraph":
      return new Paragraph({children:block.runs.map(run => new TextRun(run))});
    case "bullet":
      return new Paragraph({text:block.text, bullet:{level:block.level ?? 0}});
    case "pageBreak":
      return new Paragraph({ children: [new PageBreak()] });
    case "image":
      return new Paragraph({
        children: [
          new ImageRun({
            type: mimeFor[block.mime],
            data: imageBytes(block),
            transformation: fitImage(block, block.width, block.height),
            altText: {
              name: block.alt,
              title: block.alt,
              description: block.alt,
            },
          }),
        ],
      });
    case "table":
      validateTable(block.rows);
      return new Table({
        width: { type: WidthType.PERCENTAGE, size: 100 },
        rows: block.rows.map(
          (row, index) =>
            new TableRow({
              tableHeader: index === 0,
              cantSplit: true,
              children: row.map(
                (text) =>
                  new TableCell({
                    children: [
                      new Paragraph({
                        spacing: { before: 20, after: 20 },
                        children: [new TextRun({ text, bold: index === 0 })],
                      }),
                    ],
                  }),
              ),
            }),
        ),
      });
    default:
      throw new Error("未知 Word 对象");
  }
}
async function word(spec) {
  const footnotes = {};
  const blocks = spec.blocks.map(block => wordBlock(block, footnotes));
  const document = new Document({
    footnotes,
    creator: "词来工作台",
    title: spec.title,
    styles: {
      default: {
        document: {
          run: {
            font: { eastAsia: "Noto Sans CJK SC", ascii: "Arial" },
            size: 22,
          },
          paragraph: { spacing: { after: 120 } },
        },
      },
    },
    sections: [
      {
        headers: spec.header
          ? { default: new Header({ children: [new Paragraph(spec.header)] }) }
          : undefined,
        footers: spec.pageNumbers || spec.footer
          ? { default: new Footer({ children: [new Paragraph({children:[
              ...(spec.footer ? [new TextRun(spec.footer)] : []),
              ...(spec.pageNumbers ? [new TextRun(spec.footer ? "  " : ""), new SimpleField("PAGE","1")] : [])
            ]})] }) }
          : undefined,
        children: [
          new Paragraph({ text: spec.title, heading: HeadingLevel.TITLE }),
          ...blocks,
        ],
      },
    ],
  });
  return Packer.toBuffer(document);
}

export function assertFormula(formula, location) {
  // The accepted grammar only contains internal A1 references, arithmetic and these tested functions.
  const token =
    /\s+|"(?:[^"\r\n]|"")*"|(?:'(?:[^'\[\]\\\/:*?\x00-\x1f]|'')+'|[\p{L}_][\p{L}\p{N}_.]*)!(?=\$?[A-Za-z]{1,3}\$?[1-9])|(?:SUM|SUMIF|SUMIFS|SUMPRODUCT|AVERAGE|AVERAGEIF|AVERAGEIFS|COUNT|COUNTA|COUNTIF|COUNTIFS|MIN|MAX|MEDIAN|ABS|ROUND|ROUNDUP|ROUNDDOWN|INT|MOD|IF|IFERROR|AND|OR|NOT|INDEX|MATCH|VLOOKUP|HLOOKUP|LEFT|RIGHT|MID|LEN|TRIM|CONCATENATE|DATE|YEAR|MONTH|DAY|TRUE|FALSE)(?=\s*\()|\$?[A-Z]{1,3}\$?[1-9][0-9]{0,6}|(?:\d+(?:\.\d*)?|\.\d+)(?:E[+-]?\d+)?|<>|<=|>=|[+\-*/^():,=<>%]/giuy;
  let index = 0;
  if (!formula.length || formula.length > 512 || formula.startsWith("="))
    throw new Error(location + " 公式无效");
  while (index < formula.length) {
    token.lastIndex = index;
    if (!token.exec(formula)) {
      const rest = formula.slice(index);
      if (/^'?\[[^\]]+\][^!]*!/.test(rest)) throw new Error(location + " 含外部工作簿引用");
      const fn = /^([\p{L}_][\p{L}\p{N}_.]*)\s*\(/u.exec(rest);
      if (fn) throw new Error(location + " 含未支持的函数 " + fn[1].toUpperCase());
      throw new Error(location + " 含未支持的引用或表达式");
    }
    index = token.lastIndex;
  }
}
async function workbook(spec) {
  const book = new ExcelJS.Workbook();
  book.creator = "词来工作台";
  const names = new Set();
  const tableNames = new Set();
  let cells = 0;
  for (const data of spec.sheets) {
    if (
      names.has(data.name.toLowerCase()) ||
      /[\[\]:*?/\\]/.test(data.name) ||
      /^'|'$/.test(data.name)
    )
      throw new Error("工作表名称无效或重复");
    names.add(data.name.toLowerCase());
    const sheet = book.addWorksheet(data.name, {
      views: data.freezeRows || data.freezeColumns
        ? [{ state: "frozen", ySplit: data.freezeRows ?? 0, xSplit: data.freezeColumns ?? 0 }]
        : [],
    });
    data.rows.forEach((values, i) => {
      cells += values.length;
      if (cells > 40000) throw new Error("工作簿单元格数超过限制");
      values.forEach((value, j) => {
        const cell = sheet.getCell(i + 1, j + 1);
        if (value && typeof value === "object" && "date" in value) {
          const parsed = new Date(value.date + "T00:00:00.000Z");
          if (
            !Number.isFinite(parsed.getTime()) ||
            parsed.toISOString().slice(0, 10) !== value.date ||
            value.date < "1900-03-01"
          )
            throw new Error(data.name + "!" + cell.address + " 日期无效");
          cell.value = parsed;
          cell.numFmt = "yyyy-mm-dd";
        } else if (value !== null && typeof value === "object") {
          assertFormula(value.formula, data.name + "!" + cell.address);
          cell.value = { formula: value.formula };
        } else cell.value = value;
      });
    });
    function bounds(ref) {
      const [start, end] = ref.split(":").map(address => sheet.getCell(address));
      if (end.col < start.col || end.row < start.row || end.col > 100 || end.row > 1000)
        throw Error(data.name + " 范围越界 " + ref);
      return {start,end};
    }
    for (const {column,width} of data.columnWidths ?? []) sheet.getColumn(column).width = width;
    if (data.autoFilter) {
      bounds(data.autoFilter);
      if (data.table) throw Error("同一工作表请选用表格自带的筛选或普通筛选区域");
      sheet.autoFilter = data.autoFilter;
    }
    if (data.table) {
      const {start,end} = bounds(data.table.range);
      const tableName = data.table.name.toLowerCase();
      if (tableNames.has(tableName) || /^(?:[a-z]{1,3}[1-9][0-9]*|r[0-9]*c[0-9]*|[rc])$/i.test(tableName))
        throw Error("Excel 表名称无效或重复");
      tableNames.add(tableName);
      if (end.row <= start.row || end.row > data.rows.length || end.col > data.rows[start.row-1].length)
        throw Error("Excel 表须覆盖已有表头和数据行");
      for (const merge of data.merges ?? []) {
        const other=bounds(merge);
        if (start.row<=other.end.row && end.row>=other.start.row && start.col<=other.end.col && end.col>=other.start.col)
          throw Error("Excel 表与合并区域重叠");
      }
      const headers = data.rows[start.row-1].slice(start.col-1,end.col);
      if (headers.some(h => typeof h !== "string" || !h.trim() || h.length>255) || new Set(headers.map(h=>h.toLowerCase())).size !== headers.length)
        throw Error("Excel 表头须为互不重复的文字");
      const rows=[];
      for (let row=start.row+1;row<=end.row;row++) {
        rows.push(headers.map((_,index)=>sheet.getCell(row,start.col+index).value));
      }
      sheet.addTable({name:data.table.name,ref:start.address,headerRow:true,totalsRow:false,columns:headers.map(name=>({name,filterButton:true})),rows});
    }
    for (const {range,options} of data.dropdowns ?? []) {
      bounds(range);
      const list=options.join(",");
      if (list.length>253 || options.some(s=>/[",;\r\n]/.test(s)) || new Set(options).size!==options.length)
        throw Error("下拉选项重复、超长或包含分隔符");
      sheet.dataValidations.add(range,{type:"list",allowBlank:true,showErrorMessage:true,errorStyle:"stop",error:"请选择列表中的值",formulae:['"'+list+'"']});
    }
    for (const {range,operator,value,color} of data.highlights ?? []) {
      bounds(range);
      sheet.addConditionalFormatting({ref:range,rules:[{type:"cellIs",operator,formulae:[value],style:{fill:{type:"pattern",pattern:"solid",bgColor:{argb:"FF"+color}}}}]});
    }
    for (const { column, format } of data.numberFormats ?? [])
      sheet.getColumn(column).numFmt = format;
    for (const range of data.merges ?? []) {
      const match =
        /^([A-Z]{1,2})([1-9]\d{0,2}|1000):([A-Z]{1,2})([1-9]\d{0,2}|1000)$/.exec(
          range,
        );
      if (!match) throw new Error("合并范围无效");
      const start = sheet.getCell(match[1] + match[2]),
        end = sheet.getCell(match[3] + match[4]);
      if (end.col > 100 || end.col < start.col || end.row < start.row)
        throw new Error("合并范围超出界限");
      for (let row = start.row; row <= end.row; row++)
        for (let col = start.col; col <= end.col; col++) {
          if (
            (row !== start.row || col !== start.col) &&
            sheet.getCell(row, col).value !== null
          )
            throw new Error("合并区域含会被覆盖的值");
        }
      sheet.mergeCells(range);
    }
  }
  book.calcProperties.fullCalcOnLoad = true;
  return book.xlsx.writeBuffer();
}
// 估算登记版式的行宽，最终分页仍由实际渲染核验。
function textUnits(text) {
  return Array.from(text).reduce(
    (sum, c) => sum + (/[\u1100-\u11ff\u2e80-\uffef]/u.test(c) ? 1 : 0.57),
    0,
  );
}
function checkSlideLayout(page, data) {
  const issue = (part) => {
    throw new Error("第" + page + "页 " + part + " 超出登记版式可用区域");
  };
  if (data.title.includes("\n") || textUnits(data.title) > 30) issue("标题");
  const hasVisual = Boolean(data.table || data.chart || data.image);
  const lines = (data.paragraphs ?? [])
    .flatMap((p) => p.split("\n"))
    .reduce(
      (n, line) =>
        n + Math.max(1, Math.ceil(textUnits(line) / (hasVisual ? 14 : 43))),
      0,
    );
  if (lines > 14) issue("正文");
  if (data.table) {
    const cells = data.table.rows,
      cols = cells[0].length;
    const budget = (data.paragraphs?.length ? 34 : 52) / cols;
    if (
      cells.reduce(
        (n, row) =>
          n + Math.max(1, ...row.map((c) => Math.ceil(textUnits(c) / budget))),
        0,
      ) > 16
    )
      issue("表格");
  }
  if (
    data.chart &&
    (data.chart.labels.length > 16 ||
      data.chart.series.length > 5 ||
      data.chart.labels.some((v) => textUnits(v) > 12))
  )
    issue("图表标签");
}
function addSlideVisual(slide,ppt,data,area,index) {
    if (data.table) {
      validateTable(data.table.rows);
      const rows = data.table.rows.map((row, index) =>
        row.map((text) => ({
          text,
          options:
            index === 0
              ? { fill: { color: "234B5D" }, color: "FFFFFF", bold: true }
              : {
                  fill: { color: index % 2 ? "F4F7F8" : "FFFFFF" },
                  color: "19334B",
                },
        })),
      );
      slide.addTable(rows, {
        x: area.x,
        y: area.y,
        w: area.w,
        rowH: Math.min(0.72, area.h / rows.length),
        autoPage: false,
        fontSize: rows.length <= 5 ? 19 : 14,
        valign: "mid",
        margin: 0.09,
        border: { pt: 0.6, color: "CFD9DC" },
      });
    }
    if (data.chart) {
      const chart = data.chart;
      if (chart.series.some((s) => s.values.length !== chart.labels.length))
        throw new Error("第" + (index + 1) + "页图表数据与分类数量不一致");
      const radial = chart.type === "pie" || chart.type === "doughnut";
      if (radial && (chart.series.length !== 1 || chart.series[0].values.some(v => v < 0) || !chart.series[0].values.some(v=>v>0)))
        throw Error("占比图须有一个非负数列且总数大于零");
      slide.addChart(
        ppt.ChartType[chart.type],
        chart.series.map((s) => ({
          name: s.name,
          labels: chart.labels,
          values: s.values,
        })),
        {
          ...area,
          barDir: "col",
          varyColors: radial,
          showLegend: radial || chart.series.length > 1,
          showValue: true,
          showTitle: false,
          chartColors: ["287284", "BA7737", "51669E"],
        },
      );
    }
    if (data.image) {
      const { width: w, height: h } = fitImage(data.image, area.w, area.h);
      slide.addImage({
        data: data.image.mime + ";base64," + data.image.base64,
        altText: data.image.alt,
        x: area.x + (area.w - w) / 2,
        y: area.y + (area.h - h) / 2,
        w,
        h,
      });
    }
}
async function presentation(spec) {
  const ppt = new PptxGenJS();
  ppt.layout = "LAYOUT_WIDE";
  ppt.author = "词来工作台";
  ppt.title = spec.title;
  for (const [index, data] of spec.slides.entries()) {
    checkSlideLayout(index + 1, data);
    const slide = ppt.addSlide();
    if ([data.table, data.chart, data.image].filter(Boolean).length > 1)
      throw new Error("第" + (index + 1) + "页仅有一个图表、表格或图片区域");
    const visual = data.table || data.chart || data.image;
    const cover = index === 0 && !visual && !data.elements && spec.slides.length > 1;
    if (cover) slide.background = { color: "19334B" };
    slide.addText(data.title, {
      x: 0.6,
      y: cover ? 2.05 : 0.3,
      w: 12.05,
      h: cover ? 1.05 : 0.8,
      fontSize: cover ? 34 : 28,
      bold: true,
      color: cover ? "FFFFFF" : "19334B",
      margin: 0,
      valign: "mid",
    });
    if (data.paragraphs?.length) {
      const paragraphs = data.paragraphs.join("\n");
      slide.addText(paragraphs, {
        x: 0.6,
        y: cover ? 3.4 : 1.32,
        w: visual ? 3.9 : 12,
        h: cover ? 2.2 : 5.4,
        fontSize: 18,
        margin: 0,
        valign: "top",
        breakLine: false,
        paraSpaceAfter: 8,
        color: cover ? "CFDEE4" : "243749",
      });
    }
    const x = data.paragraphs?.length ? 4.8 : 0.6;
    const area = { x, y: 1.35, w: 12.7 - x, h: 5.5 };
    if (data.notes) slide.addNotes(data.notes);
    if (data.elements) {
      if (visual || data.paragraphs?.length) throw Error("自定义元素和自动排版内容须分开");
      for (const item of data.elements) {
        const {x,y,w,h}=item;
        if (x+w>13.3334 || y+h>7.5) throw Error("第"+(index+1)+"页对象超出画布范围");
        const frame={x,y,w,h};
        if (item.type==="text") {
          slide.addText(item.text,{...frame,margin:0,fontSize:item.fontSize??18,color:item.color??"19334B",bold:item.bold??false,valign:"mid"});
        } else if (item.type==="shape") {
          slide.addShape(ppt.ShapeType[item.shape],{...frame,fill:{color:item.fill},line:{color:item.fill}});
        } else {
          addSlideVisual(slide,ppt,item,frame,index);
        }
      }
    } else {
      addSlideVisual(slide,ppt,data,area,index);
    }
  }
  return ppt.write({ outputType: "nodebuffer", compression: true });
}
export async function generateOffice(spec) {
  if (
    Buffer.byteLength(JSON.stringify(spec) ?? "") > 2 * 1024 * 1024 ||
    !checkSpec(spec)
  ) {
    const error = checkSpec.errors?.find(
      (e) => e.instancePath && e.keyword !== "const",
    );
    throw new Error(
      "Office 内容结构无效" +
        (error ? " " + error.instancePath + " " + error.message : ""),
    );
  }
  const bytes = Buffer.from(
    await { docx: word, xlsx: workbook, pptx: presentation }[spec.format](spec),
  );
  if (bytes.length > limit) throw new Error("文件超过 32 MiB");
  inspectDocument({
    name: "output." + spec.format,
    bytes,
    revision: 1,
    digest: sha256(bytes),
  });
  return bytes;
}
