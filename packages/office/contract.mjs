const string = (maxLength, minLength = 0) => ({
  type: "string",
  minLength,
  maxLength,
});
const array = (items, maxItems, minItems = 0) => ({
  type: "array",
  items,
  minItems,
  maxItems,
});
const obj = (properties, required = Object.keys(properties)) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const title = string(160, 1);
const text = string(2000);
const cell = {
  anyOf: [
    text,
    { type: "number" },
    { type: "boolean" },
    { type: "null" },
    obj({ formula: string(512, 1) }),
    obj({ date: { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" } }),
  ],
};
const image = obj({
  type: { const: "image" },
  mime: { enum: ["image/png", "image/jpeg"] },
  base64: string(500000, 1),
  alt: title,
  width: { type: "integer", minimum: 1, maximum: 600 },
  height: { type: "integer", minimum: 1, maximum: 500 },
});
const table = obj({
  type: { const: "table" },
  rows: array(array(text, 20, 1), 300, 1),
});
const block = {
  oneOf: [
    obj({ type: { const: "heading" }, text, level: { type: "integer", minimum: 1, maximum: 6 } }, ["type", "text"]),
    obj({ type: { const: "paragraph" }, text, footnote: text }, ["type", "text"]),
    obj({ type: { const: "bullet" }, text, level: { type: "integer", minimum: 0, maximum: 5 } }, ["type", "text"]),
    obj({ type: { const: "richParagraph" }, runs: array(obj({ text, bold: {type:"boolean"}, italic: {type:"boolean"} }, ["text"]), 100, 1) }),
    table,
    image,
    obj({ type: { const: "pageBreak" } }),
  ],
};
const chart = obj({
  type: { enum: ["bar", "line", "pie", "doughnut", "area"] },
  labels: array(title, 40, 1),
  series: array(
    obj({ name: title, values: array({ type: "number" }, 40, 1) }),
    8,
    1,
  ),
});
const box = {
  x: {type:"number",minimum:0,maximum:13.3334}, y: {type:"number",minimum:0,maximum:7.5},
  w: {type:"number",exclusiveMinimum:0,maximum:13.3334}, h: {type:"number",exclusiveMinimum:0,maximum:7.5},
};
const color = {type:"string",pattern:"^[0-9A-Fa-f]{6}$"};
const elements = array({oneOf:[
  obj({...box,type:{const:"text"},text,fontSize:{type:"number",minimum:8,maximum:80},color,bold:{type:"boolean"}},["type","x","y","w","h","text"]),
  obj({...box,type:{const:"shape"},shape:{enum:["rect","roundRect","ellipse","rightArrow","downArrow"]},fill:color}),
  obj({...box,type:{const:"chart"},chart}),obj({...box,type:{const:"table"},table}),obj({...box,type:{const:"image"},image}),
]},30,1);
const slide = obj({ title, elements, paragraphs: array(text, 9), notes: string(4000,1), table, image, chart }, [
  "title",
]);
const range = {type:"string", pattern:"^[A-Z]{1,2}[1-9][0-9]{0,3}:[A-Z]{1,2}[1-9][0-9]{0,3}$"};
const sheet = obj(
  {
    name: string(31, 1),
    rows: array(array(cell, 100), 1000, 1),
    freezeRows: { type: "integer", minimum: 0, maximum: 10 },
    freezeColumns: { type: "integer", minimum: 0, maximum: 10 },
    columnWidths: array(obj({column:{type:"integer",minimum:1,maximum:100},width:{type:"number",minimum:2,maximum:100}}),100),
    autoFilter: range,
    table: obj({name:{type:"string",pattern:"^[A-Za-z_][A-Za-z0-9_]{0,63}$"},range}),
    dropdowns: array(obj({range, options: array(string(80,1),40,1)}),100),
    highlights: array(obj({range, operator:{enum:["greaterThan","lessThan","equal","greaterThanOrEqual","lessThanOrEqual"]},value:{type:"number"},color:{type:"string",pattern:"^[A-Fa-f0-9]{6}$"}}),100),
    merges: array(string(22, 3), 100),
    numberFormats: array(
      obj({
        column: { type: "integer", minimum: 1, maximum: 100 },
        format: string(70, 1),
      }),
      100,
    ),
  },
  ["name", "rows"],
);
export const officeSpecSchema = {
  oneOf: [
    obj(
      {
        format: { const: "docx" },
        title,
        header: title,
        footer: title,
        pageNumbers: {type:"boolean"},
        blocks: array(block, 500, 1),
      },
      ["format", "title", "blocks"],
    ),
    obj({ format: { const: "xlsx" }, sheets: array(sheet, 30, 1) }),
    obj({ format: { const: "pptx" }, title, slides: array(slide, 80, 1) }),
  ],
};
export const mediaTypes = Object.freeze({
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
});
