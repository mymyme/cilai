const assert = require("node:assert/strict");
const http = require("node:http");
const { once } = require("node:events");
const { BrowserWindow } = require("electron");
const { BrowserRuntime } = require("./browser");
const { BrowserMcpServer } = require("./browser-mcp");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");

async function waitFor(read) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 80));
  }
  throw new Error("PDF 正文未在时限内呈现");
}

async function pageHasColor(contents, page) {
  const image = await contents.capturePage({ x: 0, y: 0, width: 700, height: 460 }, { stayHidden: true });
  const bytes = image.toBitmap();
  let matches = 0;
  for (let i = 0; i < bytes.length; i += 20) {
    const [blue, red] = [bytes[i], bytes[i + 2]];
    if (page === 0 ? red > 160 && blue < 100 : blue > 150 && red < 100) matches++;
  }
  return bytes.length > 0 && matches > bytes.length / 20 / 8;
}

async function verifyViewer(contents) {
  const viewer = await waitFor(() => contents.mainFrame.framesInSubtree.find(frame =>
    frame.url === "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html"));
  await waitFor(() => viewer.executeJavaScript("document.querySelector('pdf-viewer')?.documentDimensions?.pageDimensions?.length === 2"));
  for (const page of [0, 1]) {
    await viewer.executeJavaScript(`document.querySelector('pdf-viewer').viewport.goToPage(${page})`);
    await waitFor(() => pageHasColor(contents, page));
  }
}

async function verifyBrowserPdf() {
  const host = new BrowserWindow({ show: false, width: 900, height: 650, webPreferences: { webviewTag: true } });
  const runtime = new BrowserRuntime({});
  const screenshots = await mkdtemp(path.join(tmpdir(), "cilai-browser-pdf-"));
  const browserMcp = new BrowserMcpServer(runtime);
  browserMcp.setScreenshotDirectory(screenshots);
  const document = '<style>@page{size:600px 800px;margin:0}body{margin:0}.one,.two{height:800px}.one{break-after:page;background:#dc3232}.two{background:#2846dc}</style><div class="one">First</div><div class="two">Second</div>';
  await host.loadURL("data:text/html," + encodeURIComponent(document));
  const pdf = await host.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true });
  const server = http.createServer((req, res) => {
    if (req.url === "/inline.pdf") res.writeHead(200, { "Content-Type": "application/pdf" }).end(pdf);
    else res.writeHead(200, { "Content-Type": "text/html" }).end('<iframe src="/inline.pdf" width="720" height="520"></iframe>');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  try {
    await host.loadURL("about:blank");
    {
      const attached = once(host.webContents, "did-attach-webview");
      const partition = "persist:ai-browser-legacy";
      await host.webContents.executeJavaScript(`(() => {
        const view = document.createElement('webview');
        view.setAttribute('partition', ${JSON.stringify(partition)});
        view.src = 'about:blank';
        view.style.cssText = 'display:flex;width:800px;height:580px';
        document.body.append(view);
      })()`);
      const [, contents] = await attached;
      runtime.adopt("pdf-test", contents, "test");
      for (const route of ["/inline.pdf", "/embedded"]) {
        await runtime.navigate(origin + route, "test", "visible");
        await verifyViewer(contents);
        console.log("ai", route, "两页像素与翻页通过");
      }
      await host.webContents.executeJavaScript("document.querySelector('webview').remove()");
    }
    for (const route of ["/inline.pdf", "/embedded"]) {
      await runtime.navigate(origin + route, "background-pdf", "background");
      const tab = runtime.current("background-pdf");
      await verifyViewer(tab.contents);
      assert.equal(tab.background.isVisible(), false);
      assert.equal(runtime.state().tabs.some(item => item.id === tab.id), false);
      console.log("background", route, "离屏两页像素与翻页通过");
    }
    const captured = await browserMcp.conversationScreenshot({}, "background-pdf");
    const screenshotId = captured[0].text.match(/[a-f0-9]+(?:-[a-f0-9]+){4}/)?.[0];
    assert.ok(screenshotId && captured[1].data.length > 0);
    runtime.closeConversations(["background-pdf"]);
    assert.equal((await browserMcp.conversationScreenshot({ screenshotId }, "background-pdf"))[1].data, captured[1].data);
    await assert.rejects(browserMcp.conversationScreenshot({ screenshotId }, "other-dialogue"), /当前对话没有这张截图/);
    assert.equal(host.isVisible(), false);
    console.log("后台网页关闭后原截图逐字节可读，其他对话不可读");
  } finally {
    runtime.close();
    host.destroy();
    server.close();
    await rm(screenshots, { recursive: true, force: true });
  }
}

module.exports = { verifyBrowserPdf };
