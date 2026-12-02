const assert = require("node:assert/strict");
const { randomUUID, createHash } = require("node:crypto");
const { createServer } = require("node:http");
const { mkdir, readFile } = require("node:fs/promises");
const { once } = require("node:events");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const model = "local-office-fixture";
const filename = "验收台账.xlsx";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const pause = () => new Promise(resolve => setTimeout(resolve, 125));

function findTool(tools, accept, namespace) {
  for (const tool of tools ?? []) {
    if (accept(tool)) return { name: tool.name, namespace, parameters: tool.parameters };
    if (tool.type === "namespace") {
      const match = findTool(tool.tools, accept, tool.name);
      if (match) return match;
    }
  }
  return null;
}

function sendText(events, id, text) {
  const message = { id, type: "message", role: "assistant", content: [] };
  events.push({ type: "response.output_item.added", item: message, output_index: 0 },
    { type: "response.content_part.added", item_id: id, output_index: 0, content_index: 0, part: { type: "output_text", text: "" } },
    { type: "response.output_text.delta", delta: text, item_id: id, output_index: 0, content_index: 0 },
    { type: "response.output_item.done", item: { ...message, content: [{ type: "output_text", text }] } });
}

function fixtureModel() {
  const failures = [];
  const receipts = new Map();
  const received = new Map();
  const server = createServer(async (req, res) => {
    try {
      if (req.method === "GET") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: [{ id: model, object: "model" }], models: [{ name: model, model }] }));
        return;
      }
      assert.equal(req.url, "/v1/responses");
      assert.equal(req.headers.authorization, undefined);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      const inputs = body.input ?? [];
      const latest = inputs.findLastIndex(item => item.role === "user" && item.type === "message");
      const items = inputs.slice(Math.max(0, latest));
      const user = JSON.stringify(items[0] ?? {});
      const scenario = /LOCAL_OFFICE_(CREATE|DENY|APPEND|READ|DISABLED)/.exec(user)?.[1];
      const reply = scenario === "DENY" ? "原件写入未批准。"
        : scenario === "DISABLED" ? "Office 文档插件已停用。" : "本机 Office 验收操作已返回。";
      const id = randomUUID();
      const events = [{ type: "response.created", response: { id } }];
      const call = (tool, args, callId) => {
        assert.ok(tool, `模型未收到工具 ${callId}`);
        events.push({ type: "response.output_item.done", item: {
          type: "function_call", call_id: callId, name: tool.name, namespace: tool.namespace, arguments: JSON.stringify(args),
        } });
      };
      const formal = findTool(body.tools, tool => tool.name === "cilai_submit_workbench_result");
      const validation = findTool(body.tools, tool => tool.name === "cilai_submit_application_result");
      const named = label => findTool(body.tools, tool => tool.description?.includes(label));
      const prior = items.find(item => item.type === "function_call" && item.call_id === `office-${scenario}`);
      if (validation && !items.some(item => item.type === "function_call" && item.call_id === "office-probe")) {
        const prompt = inputs.flatMap(item => item.content ?? []).map(part => part.text ?? "").find(text => text.includes("只调用 cilai_submit_application_result 一次"));
        const parsed = /taskId=([^，]+)，inputDigest=([^，]+)，result=\{"nonce":"([^"]+)"\}/.exec(prompt);
        assert.ok(parsed, "工具验证缺少校验参数");
        call(validation, { taskId: parsed[1], inputDigest: parsed[2], result: { nonce: parsed[3] } }, "office-probe");
      } else if (scenario && !prior && scenario !== "DISABLED") {
        received.set(scenario, body.tools);
        const args = scenario === "CREATE" ? { path: filename, operationId: randomUUID(), calculate: true,
          spec: { format: "xlsx", sheets: [{ name: "明细", rows: [["品名", "数量"], ["甲", 2], ["合计", { formula: "SUM(B2:B2)" }]] }] } }
          : scenario === "READ" ? { path: filename } : { path: filename, sheet: "明细", rows: [["加项", 0], ["已复核", false]] };
        call(named(scenario === "CREATE" ? "在本地项目新建 Office 文件"
          : scenario === "READ" ? "读取本地 Office 文件" : "追加数据行"), args, `office-${scenario}`);
      } else if (formal && !items.some(item => item.type === "function_call" && item.name === formal.name)) {
        if (scenario === "DISABLED") {
          assert.equal(named("读取本地 Office 文件"), null);
          received.set(scenario, body.tools);
        }
        const output = items.find(item => item.type === "function_call_output" && item.call_id === `office-${scenario}`);
        if (output) receipts.set(scenario, JSON.stringify(output));
        const args = { schemaVersion: 1, reply, waitingForInput: null, artifactPaths: [] };
        if (formal.parameters?.properties?.decision) Object.assign(args, {
          decision: "unclassified", taskId: "", taskTitle: "", objective: "", expectedOutput: "", completionCriteria: "",
          conversationStatus: "", stage: "", outcomeTitle: "", outcomeSummary: "", reason: "隔离验收", confidence: 1,
        });
        call(formal, args, "office-formal");
      } else {
        const nonce = /只回复下面这串校验文本[^"]*?([0-9a-f]{32})/.exec(JSON.stringify(body))?.[1];
        sendText(events, `message-${id}`, scenario ? reply : nonce ?? "本机连接已响应");
      }
      events.push({ type: "response.completed", response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
    } catch (error) {
      failures.push(error.message);
      res.writeHead(500).end(error.message);
    }
  });
  return { server, failures, receipts, received };
}

async function checkLocalOffice(contents, service, profileRoot, resourcesPath) {
  const root = path.join(profileRoot, "office-check");
  await mkdir(root);
  const fixture = fixtureModel();
  fixture.server.listen(0, "127.0.0.1");
  await once(fixture.server, "listening");
  const rpc = (method, params = {}) => service.call("app_server_request", { method, params });
  const wait = async (check, label, timeout = 40000) => {
    const deadline = Date.now() + timeout;
    do {
      if (fixture.failures.length) throw new Error(fixture.failures.join("；"));
      const result = await check();
      if (result) return result;
      await pause();
    } while (Date.now() < deadline);
    throw new Error(label);
  };
  try {
    const { result: connection } = await service.call("model_connection_save", { request: {
      prepare: { operationId: randomUUID(), connectionId: null, expectedConfigRevision: null,
        config: { name: "验收回环", kind: "local", baseUrl: `http://127.0.0.1:${fixture.server.address().port}/v1`,
          localRuntime: "ollama", authMode: "none", enabled: true, network: { mode: "direct" } },
        credentialAction: "clear", networkCredentialAction: "keep" },
      secret: null, networkSecret: null,
    } });
    await service.call("model_descriptor_save", { request: { connectionId: connection.connectionId, modelId: model,
      displayName: "Office 本地模型", expectedRevision: null, contextWindowTokens: null, inputModalities: ["text"],
      defaultReasoningEffort: null, supportedReasoningEfforts: [] } });
    const validation = await service.call("model_connection_validate", { request: {
      runtimeKind: "workbench", connectionId: connection.connectionId, modelId: model, layer: "tools",
      expectedConfigRevision: connection.configRevision, expectedAuthGeneration: connection.authGeneration,
    } });
    assert.equal(validation.outcome, "passed", JSON.stringify(validation));
    const { workspace } = await rpc("workspace/create", { localRoot: root, displayName: "Office 验收目录", clientOperationId: randomUUID() });
    const { project } = await rpc("project/create", { workspaceIds: [workspace.workspaceId],
      displayName: "Office 验收项目", goal: "在本地读取并修改专业文档",
      clientOperationId: randomUUID(), requestFingerprint: digest(workspace.workspaceId) });
    const context = { projectId: project.projectId, workspaceId: workspace.workspaceId, workspaceRoot: root };
    const initial = await service.call("ai_runtime_snapshot", { refreshNativeCatalog: false });
    const modelSelection = { connectionId: connection.connectionId, modelId: model, reasoningEffort: null };
    const begin = (scenario, prompt, mode = "request", conversationId) => {
      const common = { content: `LOCAL_OFFICE_${scenario} ${prompt}`, clientMessageId: randomUUID(),
        modelSelection, modelOverride: model, executionTarget: "model", permissionMode: mode, planning: false };
      if (conversationId) return service.call("ai_message_send", { request: { ...common, conversationId } });
      return service.call("ai_conversation_start", { request: { ...common,
        title: "Office 本地验收", conversationType: "task", mode: "edit", agentId: initial.agents[0].agentId, context } }).then(result => result.run);
    };
    const approvals = run => service.call("ai_runtime_approval_snapshot", { runIds: [run.runId] }).then(value => value.permissionRequests);
    const finished = run => wait(async () => {
      const state = await service.call("ai_runtime_snapshot", { refreshNativeCatalog: false, conversationId: run.conversationId });
      const current = state.runs.find(item => item.runId === run.runId);
      if (current?.status === "failed") throw new Error(JSON.stringify(current));
      return current?.status === "completed" && !current.threadWriterActive && current;
    }, "Office 对话运行未结束", 120000);
    const decide = async (run, decision) => {
      const permission = await wait(async () => (await approvals(run)).find(item => item.status === "pending"), "原件操作未请求统一审批");
      assert.match(permission.reason, /验收台账\.xlsx/);
      await service.call("ai_permission_request_resolve", { request: {
        permissionRequestId: permission.permissionRequestId, decision, decidedBy: "本地验收",
      } });
    };
    const created = await finished(await begin("CREATE", `新建 ${filename}`));
    assert.match(fixture.receipts.get("CREATE") ?? "", /succeeded/);
    const target = path.join(root, filename);
    const original = await readFile(target);
    assert.equal(created.artifacts.length, 1);
    assert.equal((await approvals(created)).length, 0);
    assert.match(fixture.receipts.get("CREATE"), /LibreOffice/);
    const denied = await begin("DENY", `在 ${filename} 末尾追加记录`, "request", created.conversationId);
    await decide(denied, "rejected");
    await finished(denied);
    assert.deepEqual(await readFile(target), original);
    const appended = await begin("APPEND", `在 ${filename} 末尾追加记录`, "request", created.conversationId);
    await decide(appended, "approved");
    const result = await finished(appended);
    assert.equal(result.artifacts.length, 1);
    const bytes = await readFile(target);
    assert.notEqual(digest(bytes), digest(original));
    const office = path.join(resourcesPath, "sidecar", "office-runtime");
    const { unzipSync, strFromU8 } = await import(pathToFileURL(path.join(office, "node_modules", "fflate", "esm", "index.mjs")).href);
    const zip = unzipSync(bytes);
    const sheet = strFromU8(zip["xl/worksheets/sheet1.xml"]);
    assert.match(sheet, /r="B4"[^>]*><v>0<\/v>/);
    assert.match(sheet, /r="B5"[^>]*t="b"[^>]*><v>0<\/v>/);
    assert.match(sheet, /<f>SUM\(B2:B2\)<\/f>/);
    await finished(await begin("READ", `只读取 ${filename}`, "read-only", created.conversationId));
    assert.equal(findTool(fixture.received.get("READ"), tool => /追加数据行|新建 Office|把原文改成新文字/.test(tool.description ?? "")), null);
    await wait(() => contents.executeJavaScript(`(() => {
      const nav = document.querySelector('nav[aria-label="主导航"] button[aria-label="应用"]');
      if (nav) nav.click();
      return Boolean(nav);
    })()`), "无法进入应用目录");
    await wait(() => contents.executeJavaScript(`(() => {
      const toggle = document.querySelector('[role="switch"][aria-label="Office 文档"]');
      if (!toggle || toggle.disabled || toggle.getAttribute('aria-checked') !== 'true') return false;
      toggle.click();
      return true;
    })()`), "找不到 Office 插件开关");
    await wait(async () => (await rpc("office/pluginState")).enabled === false, "Office 插件未停用");
    await finished(await begin("DISABLED", `读取 ${filename}`, "read-only", created.conversationId));
    return { created: true, recalculated: true, approvalDeniedWithoutWrite: true, appended: true, readOnly: true, pluginDisabled: true };
  } finally {
    fixture.server.closeAllConnections();
    await new Promise(resolve => fixture.server.close(resolve));
  }
}

module.exports = { checkLocalOffice };
