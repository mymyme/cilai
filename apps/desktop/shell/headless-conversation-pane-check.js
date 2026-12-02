const assert = require("node:assert/strict");
const { randomUUID, createHash } = require("node:crypto");
const { mkdir, readFile, writeFile } = require("node:fs/promises");
const path = require("node:path");

async function waitFor(contents, expression, label) {
  const deadline = Date.now() + 12000;
  do {
    const result = await contents.executeJavaScript(expression);
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw new Error(label);
}

async function checkConversationPane(contents, service, profileRoot) {
  const root = path.join(profileRoot, "pane-check");
  await mkdir(root);
  const name = "副屏验收.md";
  const text = "# 副屏原件校验\n\n工作区文件保持可读。\n";
  await writeFile(path.join(root, name), text, { flag: "wx" });
  const digest = value => createHash("sha256").update(value).digest("hex");
  const rpc = (method, params) => service.call("app_server_request", { method, params });
  const { workspace } = await rpc("workspace/create", {
    localRoot: root, displayName: "副屏验收目录", clientOperationId: randomUUID(),
  });
  const { project } = await rpc("project/create", {
    workspaceIds: [workspace.workspaceId], displayName: "副屏验收项目", goal: "查看隔离工作区文件",
    clientOperationId: randomUUID(), requestFingerprint: digest(workspace.workspaceId),
  });
  const conversation = await service.call("ai_conversation_create", { request: {
    title: "副屏验收会话", conversationType: "direct", mode: "discuss",
    context: { workspaceId: workspace.workspaceId, workspaceName: workspace.displayName,
      workspaceRoot: root, projectId: project.projectId, projectName: project.displayName },
  }});
  const click = async (selector, label) => waitFor(contents, `(() => {
    const node = [...document.querySelectorAll(${JSON.stringify(selector)})].find(item => item.getClientRects().length);
    if (!node || node.disabled) return false;
    node.click();
    return true;
  })()`, label);
  await click('nav[aria-label="主导航"] button[aria-label="对话"]', "对话导航未就绪");
  await waitFor(contents, `(() => {
    const item = [...document.querySelectorAll(".ai-conversation-open")].find(node => node.title === "副屏验收会话");
    if (!item) return false;
    item.click();
    return true;
  })()`, "没有加载隔离对话");
  await click('.ai-workbench button[aria-label="项目文件"]', "项目文件入口未就绪");
  await click('#conversation-secondary-directory button[title="副屏验收.md"]', "未读到工作区目录");
  await waitFor(contents, 'document.querySelector(".conversation-secondary-file")?.innerText.includes("副屏原件校验")', "Markdown 未显示在副屏");
  await click('button[aria-label="显示产物与来源"]', "未打开成果浮窗");
  await waitFor(contents, 'Boolean(document.querySelector(".ai-conversation-info-panel") && document.querySelector(".conversation-secondary-file"))', "副屏和成果浮窗未同时显示");
  await click('button[aria-label="收起文件目录"]', "文件目录无法单独收起");
  await waitFor(contents, 'document.querySelector("#conversation-secondary-directory")?.hidden && Boolean(document.querySelector(".conversation-secondary-file"))', "收起目录后文件预览丢失");
  await click('button[aria-label="收起副屏"]', "副屏无法单独收起");
  await waitFor(contents, 'document.querySelector("#conversation-secondary-screen")?.dataset.open === "false" && Boolean(document.querySelector(".ai-conversation-info-panel"))', "收起副屏也关闭了成果浮窗");
  await click('nav[aria-label="主导航"] button[aria-label="项目"]', "项目导航未就绪");
  await click('button[aria-label="删除项目 副屏验收项目"]', "项目行没有删除入口");
  await waitFor(contents, `(() => {
    const dialog = document.querySelector('[aria-label="删除项目确认"]');
    const button = dialog && [...dialog.querySelectorAll("button")].find(item => item.textContent === "确认删除");
    if (!button || dialog.querySelector("input")) return false;
    button.click();
    return true;
  })()`, "单击确认没有受理删除");
  await waitFor(contents, '!document.querySelector("button[aria-label=\\"删除项目 副屏验收项目\\"]") && !document.querySelector("[aria-label=\\"删除项目确认\\"]")', "项目删除未完成");
  assert.equal(await readFile(path.join(root, name), "utf8"), text);
  const current = await service.call("ai_runtime_snapshot", {});
  assert.ok(current.conversations.some(item => item.conversationId === conversation.conversationId));
  return { projectDeleted: true, fileRetained: true, conversationRetained: true, previewAndPopover: true, directoryIndependent: true };
}

module.exports = { checkConversationPane };
