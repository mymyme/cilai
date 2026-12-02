const assert = require("node:assert/strict");
const test = require("node:test");
const { isPdfViewerStream } = require("./pdf-viewer-navigation");

test("仅接受内置查看器为允许的 PDF 文档加载的子框架流", () => {
  const origin = "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai";
  const document = { url: "https://example.com/document" };
  const viewer = { origin, url: origin + "/index.html", parent: document };
  const frame = { origin, parent: viewer };
  const event = { isMainFrame: false, url: origin + "/2f4061fc-0fa9-4812-803d-1ba0fa0a545f", frame, initiator: viewer };
  const allow = url => url === document.url;
  assert.equal(isPdfViewerStream(event, allow), true);
  assert.equal(isPdfViewerStream(event, () => false), false);
  for (const change of [
    { isMainFrame: true }, { frame: null }, { initiator: document }, { initiator: null },
    { url: viewer.url }, { url: event.url + "?other" }, { frame: { origin: document.url, parent: viewer } },
  ]) assert.equal(isPdfViewerStream({ ...event, ...change }, allow), false);
});
