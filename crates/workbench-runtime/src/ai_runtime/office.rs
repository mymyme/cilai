//! Local Office operations are scoped to the current conversation and selected project directory.
use super::{AiRuntimeManager, Conversation};
use crate::application_tool_adapter::{ApplicationToolAdapter, ScopeValidator};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::Arc;

#[path = "office_worker.rs"]
mod worker;
use worker::run_worker;

#[derive(Clone)]
pub(crate) struct Tools {
    manager: AiRuntimeManager,
    validate: ScopeValidator,
    scope: Value,
    root: String,
    run: String,
    writable: bool,
    pub(crate) direct: bool,
    pub(crate) only_local_read: bool,
}

impl Tools {
    pub(super) fn for_conversation(
        manager: &AiRuntimeManager,
        conversation: &Conversation,
        run: &str,
        approval_mode: &str,
        user_input: &str,
        validate: ScopeValidator,
    ) -> Result<Option<Self>, String> {
        let (Some(project), Some(workspace)) = (
            conversation.context.project_id.as_ref(),
            conversation.context.workspace_id.as_ref(),
        ) else {
            return Ok(None);
        };
        let plugin = manager
            .app_server()?
            .request_result("office/pluginState", &json!({}))?;
        if plugin["enabled"] != true {
            return Ok(None);
        }
        let input = user_input.to_lowercase();
        let names_file = [".docx", ".xlsx", ".pptx"]
            .iter()
            .any(|name| input.contains(name));
        let direct = names_file
            || ["word", "excel", "ppt", "制表", "工作簿", "幻灯片"]
                .iter()
                .any(|name| input.contains(name));
        let only_local_read = names_file
            && ["只读取", "只查看", "只打开"]
                .iter()
                .any(|term| input.contains(term))
            && ![
                "http://",
                "https://",
                "网页",
                "业务数据",
                "应用",
                "数据库",
                "写入",
                "修改",
                "追加",
                "生成",
                "新建",
                "编辑",
                "保存",
            ]
            .iter()
            .any(|term| input.contains(term));
        Ok(Some(Self {
            manager: manager.clone(),
            validate,
            scope: json!({"projectId":project,"workspaceId":workspace,
                "pluginOwner":plugin["owner"],"pluginRevision":plugin["revision"]}),
            root: conversation.context.workspace_root.clone(),
            run: run.into(),
            writable: !only_local_read
                && matches!(approval_mode, "request" | "auto-review" | "full-access"),
            direct,
            only_local_read,
        }))
    }

    pub(crate) fn fingerprint(&self) -> Value {
        json!([self.scope, self.writable, self.direct, self.only_local_read])
    }
    pub fn register(&self, adapter: &mut ApplicationToolAdapter) -> Result<(), String> {
        let query = self.clone();
        adapter.add_local_tool("office/status","查询本地 Office 操作状态",json!({"title":"查询本地 Office 操作状态","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","additionalProperties":false,"required":["path","operationId"],"properties":{"path":{"type":"string"},"operationId":{"type":"string","format":"uuid"}}}}),Arc::new(move|args|{
            (query.validate)()?;
            query.manager.app_server()?.request_result("office/status",&json!({"scope":query.scope,"relativePath":args["path"],"operationId":args["operationId"]}))
        }))?;
        let spec: Value =
            serde_json::from_str(include_str!("../../../../schemas/office-spec.json"))
                .map_err(|e| e.to_string())?;
        for (action, title) in [
            ("read", "读取本地 Office 文件"),
            ("create", "在本地项目新建 Office 文件"),
            ("edit", "修改本地 Office 对象"),
            ("template", "用本地 Office 模板生成副本"),
        ] {
            if action != "read" && !self.writable {
                continue;
            }
            let mut props =
                json!({"path":{"type":"string","description":"项目内相对路径，含扩展名"}});
            let mut required = vec!["path"];
            match action {
                "read" => {
                    props["path"] = json!({"type":"string","description":"已登记项目内现有 .docx、.xlsx 或 .pptx 的相对路径。读取已保存的 Office 原件内容。对话中的 PNG、JPEG 等截图直接从图像输入识别。",
                        "pattern":r"\.(?:[dD][oO][cC][xX]|[xX][lL][sS][xX]|[pP][pP][tT][xX])$"});
                    props["parentAnchor"] = json!({"type":"object","required":["revision","digest","part","objectId","expectedValueDigest"],"description":"逐字段复制上一次读取返回的完整页或表 anchor；不要自行构造。"});
                    props["offset"] = json!({"type":"integer","minimum":0});
                    props["limit"] = json!({"type":"integer","minimum":1,"maximum":200});
                }
                "create" => {
                    props["spec"] = spec.clone();
                    props["spec"]["description"] = json!(
                        "Office 文件内容。Excel 的 formula 字段填写不带开头等号的表达式，例如 SUM(明细!B2:B4)。"
                    );
                    required.push("spec");
                }
                _ => {
                    props["expectedDigest"] =
                        json!({"type":"string","minLength":64,"maxLength":64});
                    props["changes"] = json!({"type":"array","minItems":1,"maxItems":100,"items":{"type":"object"},"description":"从读取结果复制完整 anchor，按 editable 提供参数。accept_revision/reject_revision 按 reviews 的 reviewId；set_slide_notes 用 expectedText、text；set_chart_point 用 series、category、expectedValue、value。formula 字段填写不带开头等号的表达式。"});
                    required.push("expectedDigest");
                    if action == "edit" {
                        required.push("changes");
                    }
                    if action == "template" {
                        props["manifest"] = json!({"type":"object","description":"含 version、digest、fields 的字段映射"});
                        props["values"] = json!({"type":"object"});
                        props["sourcePath"] = json!({"type":"string"});
                        required.push("sourcePath");
                    }
                }
            }
            if action != "read" {
                props["operationId"] = json!({"type":"string","format":"uuid","description":"为本次独立写入生成标准 UUID，十六进制字符按 8-4-4-4-12 分组。同一请求重试时复用原值。"});
                props["calculate"] = json!({"type":"boolean"});
                required.push("operationId");
            }
            if action != "read" {
                props["render"] = json!({"type":"boolean"});
            }
            let schema = json!({"type":"object","properties":props,"required":required,"additionalProperties":false});
            if action == "edit" {
                self.register_text_edit(adapter)?;
                self.register_append_rows(adapter)?;
            }
            let tools = self.clone();
            adapter.add_local_tool(&format!("office/{action}"), title, json!({
                "title":title, "description":title,
                "annotations":{"readOnlyHint":action=="read","destructiveHint":action=="edit","openWorldHint":false},
                "inputSchema":schema
            }), Arc::new(move |args| tools.execute(action, &args)))?;
        }
        Ok(())
    }

    pub(crate) fn approval_catalog(&self) -> Result<Vec<(String, bool)>, String> {
        let mut adapter = ApplicationToolAdapter::new_local(None, self.validate.clone());
        self.register(&mut adapter)?;
        Ok(adapter.office_approval_catalog())
    }

    fn register_append_rows(&self, adapter: &mut ApplicationToolAdapter) -> Result<(), String> {
        let tools = self.clone();
        let title = "在 Excel 工作表末尾追加记录";
        let definition = json!({
            "title":title,"description":"按原表列顺序向已有工作表追加数据行，自动定位末行并保留原数据。",
            "annotations":{"readOnlyHint":false,"destructiveHint":true,"openWorldHint":false},
            "inputSchema":{"type":"object","additionalProperties":false,"required":["path","sheet","rows"],
                "properties":{"path":{"type":"string","pattern":r"\.[xX][lL][sS][xX]$"},
                    "sheet":{"type":"string","minLength":1},
                    "rows":{"type":"array","minItems":1,"maxItems":100,"description":"仅新增行的二维数组，不含表头；最多100个单元格。",
                        "items":{"type":"array","minItems":1,"maxItems":100,"items":{"type":["string","number","boolean","null"]}}}}}
        });
        adapter.add_local_tool(
            "office/append_rows",
            title,
            definition,
            Arc::new(move |mut args| {
                args["operationId"] = json!(tools.operation_id("append_rows", &args)?);
                tools.execute("append_rows", &args)
            }),
        )
    }

    fn register_text_edit(&self, adapter: &mut ApplicationToolAdapter) -> Result<(), String> {
        let tools = self.clone();
        let title = "按原文修改本地 Office 文件";
        let definition = json!({"title":title,"annotations":{"readOnlyHint":false,"destructiveHint":true,"openWorldHint":false},"description":"把原文改成新文字。自动在 Word 正文、Excel 文本单元格、PPT 页面中定位。每个文件调用一次。可用 sheet 和 cell 指定工作表和地址，或用 slide 指定页码。",
            "inputSchema":{"type":"object","additionalProperties":false,"required":["path","oldText","newText"],"properties":{
                "path":{"type":"string","description":"项目内相对路径，含扩展名"},"oldText":{"type":"string","minLength":1},"newText":{"type":"string"},
                "sheet":{"type":"string","minLength":1},"cell":{"type":"string","pattern":"^[A-Za-z]{1,3}[1-9][0-9]{0,6}$"},
                "slide":{"type":"integer","minimum":1}}}});
        adapter.add_local_tool(
            "office/replace_text",
            title,
            definition,
            Arc::new(move |mut args| {
                args["operationId"] = json!(tools.operation_id("replace_text", &args)?);
                tools.execute("replace_text", &args)
            }),
        )
    }

    fn operation_id(&self, action: &str, args: &Value) -> Result<String, String> {
        let key = serde_json::to_vec(&(action, &self.run, &self.scope, args))
            .map_err(|error| error.to_string())?;
        let hash = Sha256::digest(key);
        let mut bytes = [0; 16];
        bytes.copy_from_slice(&hash[..16]);
        Ok(uuid::Builder::from_custom_bytes(bytes)
            .into_uuid()
            .to_string())
    }

    fn execute(&self, action: &str, args: &Value) -> Result<Value, String> {
        (self.validate)()?;
        let path = args["path"].as_str().ok_or("缺少项目内的目标文件路径")?;
        let suffix = |name: &str| name.rsplit_once('.').map(|(_, s)| s.to_ascii_lowercase());
        let format = suffix(path);
        if !matches!(format.as_deref(), Some("docx" | "xlsx" | "pptx")) {
            return Err(
                "请选择项目内的 DOCX、XLSX 或 PPTX。对话截图请直接通过图像输入读取。".into(),
            );
        }
        let server = self.manager.app_server()?;
        let reading = action == "read";
        let modifying = matches!(action, "edit" | "append_rows" | "replace_text");
        let transform = matches!(action, "append_rows" | "replace_text");
        let fingerprint = super::persistent_threads::digest(&json!([
            action,
            self.scope["projectId"],
            self.scope["workspaceId"],
            args
        ]));
        if !reading {
            if !self.writable {
                return Err("当前对话设置为只读，无法保存 Office 文件。".into());
            }
            let previous = server.request_result("office/recover", &json!({
                "scope":self.scope,"relativePath":path,"operationId":args["operationId"],"requestDigest":fingerprint
            }))?;
            if !previous.is_null() {
                return self.register_receipt(path, previous, modifying);
            }
        }
        let mut input = args.clone();
        input["action"] = json!(action);
        input["reviewAuthor"] = json!("词来工作台");
        let mut identity = Value::Null;
        let mut expected_digest = args["expectedDigest"].clone();
        if action == "create" {
            if format.as_deref() != args["spec"]["format"].as_str() {
                return Err("目标扩展名与所选新建格式不一致。".into());
            }
        } else {
            let source = if action == "template" {
                let source = args["sourcePath"].as_str().ok_or("缺少模板路径")?;
                if source == path || suffix(source) != format {
                    return Err("请为模板副本指定同格式的新文件名。".into());
                }
                source
            } else {
                path
            };
            let original = server.request_result(
                "office/read",
                &json!({"scope":self.scope,"relativePath":source}),
            )?;
            if transform {
                expected_digest = original["digest"].clone();
            } else if !reading && expected_digest != original["digest"] {
                return Err("源文件已经变化，请重新读取后再提交。".into());
            }
            identity = original["identity"].clone();
            for key in ["name", "revision", "digest", "contentBase64"] {
                input[key] = original[key].clone();
            }
        }
        if transform {
            let plan = run_worker("office-text-edit.mjs", &input, &self.validate)?;
            input["action"] = json!("edit");
            input["changes"] = plan
                .get("changes")
                .cloned()
                .ok_or("Office 组件未返回结构化修改")?;
        }
        let mut result = run_worker("cli.mjs", &input, &self.validate)?;
        (self.validate)()?;
        if reading {
            return Ok(result);
        }
        if action == "template" {
            let current = server.request_result(
                "office/read",
                &json!({"scope":self.scope,"relativePath":args["sourcePath"]}),
            )?;
            if current["digest"] != expected_digest || current["identity"] != identity {
                return Err("保存副本前模板已经变化。".into());
            }
        }
        let content = result
            .as_object_mut()
            .and_then(|fields| fields.remove("contentBase64"))
            .ok_or("Office 组件未返回候选文档")?;
        let receipt = server.request_result("office/commit", &json!({
            "scope":self.scope,"relativePath":path,"operationId":args["operationId"],"requestDigest":fingerprint,
            "expectedDigest":if modifying {expected_digest} else {Value::Null},
            "expectedIdentity":if modifying {identity} else {Value::Null},
            "contentBase64":content,"verification":result
        }))?;
        self.register_receipt(path, receipt, modifying)
    }

    fn register_receipt(
        &self,
        path: &str,
        mut receipt: Value,
        modifying: bool,
    ) -> Result<Value, String> {
        if receipt["currentMatches"] == false {
            return Ok(receipt);
        }
        let digest = receipt["file"]["digest"]
            .as_str()
            .ok_or("保存回执缺少文件摘要")?;
        let artifact =
            self.manager
                .record_file_artifact(&self.run, &self.root, path, Some(digest))?;
        receipt["artifactPath"] = json!(artifact);
        receipt["change"] = json!(if modifying { "modified" } else { "created" });
        Ok(receipt)
    }
}
