import type { Document, Element } from "@xmldom/xmldom";

export type OfficeChart = {
  type: "bar" | "line" | "area" | "pie" | "doughnut";
  labels: string[];
  series: { name: string; values: number[] }[];
};
const ns = "http://schemas.openxmlformats.org/drawingml/2006/chart";
const select = (node: Document | Element, tag: string) =>
  Array.from(node.getElementsByTagNameNS(ns, tag));
function points(node: Element | undefined) {
  if (!node) return [];
  const list = select(node, "pt");
  if (
    list.length > 40 ||
    list.some((point, index) => Number(point.getAttribute("idx")) !== index)
  )
    return [];
  return list.map((p) => select(p, "v")[0]?.textContent ?? "");
}
export function isOfficeChart(value: unknown): value is OfficeChart {
  const c = value as OfficeChart | undefined;
  return Boolean(
    c &&
      ["bar", "line", "area", "pie", "doughnut"].includes(c.type) &&
      Array.isArray(c.labels) &&
      c.labels.length > 0 &&
      c.labels.length <= 40 &&
      c.labels.every((s) => typeof s === "string" && s.length <= 160) &&
      Array.isArray(c.series) &&
      c.series.length > 0 &&
      c.series.length <= 8 &&
      c.series.every(
        (s) =>
          s &&
          typeof s.name === "string" &&
          s.name.length <= 160 &&
          Array.isArray(s.values) &&
          s.values.length === c.labels.length &&
          s.values.every(Number.isFinite),
      ),
  );
}
export function readOfficeChart(doc: Document): OfficeChart | undefined {
  const area = select(doc, "plotArea")[0];
  if (!area) return;
  const types = Array.from(area.childNodes).filter(
    (n): n is Element =>
      n.nodeType === 1 && (n as Element).localName?.endsWith("Chart") === true,
  );
  const chart = types[0];
  if (
    types.length !== 1 ||
    !chart ||
    !["barChart", "lineChart", "areaChart", "pieChart", "doughnutChart"].includes(chart.localName ?? "")
  )
    return;
  if (
    chart.localName === "barChart" &&
    select(chart, "barDir")[0]?.getAttribute("val") !== "col"
  )
    return;
  if (
    ["stacked", "percentStacked"].includes(
      select(chart, "grouping")[0]?.getAttribute("val") ?? "",
    )
  )
    return;
  const series = select(chart, "ser"),
    labels = points(series[0] && select(series[0], "cat")[0]);
  const data = {
    type: chart.localName!.slice(0,-5),
    labels,
    series: series.map((s) => {
      const categories = points(select(s, "cat")[0]);
      const values = points(select(s, "val")[0]);
      return {
        name: select(select(s, "tx")[0] ?? s, "v")[0]?.textContent ?? "",
        values:
          categories.length === labels.length &&
          categories.every((label, i) => label === labels[i])
            ? values.map((v) => (v.trim() ? Number(v) : NaN))
            : [],
      };
    }),
  };
  if (isOfficeChart(data)) return data;
}
