//! 受项目授权约束的 Office 文件提交。相同操作号复用已持久化的候选摘要。
use super::{AppServerServices, ServiceError};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use contexthub_application::{UnitOfWork, WorkspaceRepository};
use contexthub_domain::{WorkspaceId, WorkspaceRelativePath};
use contexthub_platform_adapter::{filesystem as platform, security};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read as _, Seek as _, Write},
    path::{Path, PathBuf},
};
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct PluginStateParams {}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SetPluginState {
    owner: String,
    expected_revision: i64,
    enabled: bool,
}

impl AppServerServices {
    pub(super) fn office_plugin_state(&self) -> Result<Value> {
        let (owner, enabled, revision) = self
            .persistence()?
            .office_plugin_state()
            .map_err(|_| ServiceError::new("office_plugin_state_unavailable"))?;
        Ok(json!({ "owner":owner, "enabled":enabled, "revision":revision }))
    }

    pub(super) fn set_office_plugin_state(&mut self, p: &SetPluginState, _: i64) -> Result<Value> {
        if !self
            .persistence_mut()?
            .set_office_plugin_state(&p.owner, p.expected_revision, p.enabled)
            .map_err(|_| ServiceError::new("office_plugin_state_unavailable"))?
        {
            return Err(ServiceError::new("office_plugin_state_changed"));
        }
        self.office_plugin_state()
    }

    fn validate_office_scope(&mut self, scope: &Scope) -> Result<()> {
        let (owner, enabled, revision) = self
            .persistence()?
            .office_plugin_state()
            .map_err(|_| ServiceError::new("office_plugin_state_unavailable"))?;
        if !enabled || owner != scope.plugin_owner || revision != scope.plugin_revision {
            return Err(ServiceError::new("office_plugin_state_changed"));
        }
        let project = self.project_get(&contexthub_protocol::ProjectGetParams {
            project_id: scope.project_id.clone(),
        })?;
        if !project.workspace_ids.contains(&scope.workspace_id) {
            return Err(ServiceError::new("conversation_project_workspace_mismatch"));
        }
        Ok(())
    }
}

const MAX_BYTES: u64 = 32 * 1024 * 1024;
type Result<T> = std::result::Result<T, ServiceError>;
fn failed(_: std::io::Error) -> ServiceError {
    ServiceError::new("office_file_io_failed")
}
fn conflict() -> ServiceError {
    ServiceError::new("office_file_conflict")
}
fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[derive(Clone)]
struct Scope {
    workspace_id: String,
    project_id: String,
    plugin_owner: String,
    plugin_revision: i64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Read {
    scope: Scope,
    relative_path: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Submit {
    scope: Scope,
    relative_path: String,
    operation_id: String,
    request_digest: String,
    expected_digest: Option<String>,
    expected_identity: Option<String>,
    content_base64: String,
    verification: Option<Value>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Recover {
    scope: Scope,
    relative_path: String,
    operation_id: String,
    request_digest: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Status {
    scope: Scope,
    relative_path: String,
    operation_id: String,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Journal {
    verification: Option<Value>,
    candidate_identity: String,
    workspace: String,
    project: String,
    relative: String,
    request: String,
    root: String,
    parent: String,
    digest: String,
    previous_digest: Option<String>,
    previous_identity: Option<String>,
}
struct Target {
    path: PathBuf,
    root: PathBuf,
    root_id: String,
    parent_id: String,
}

fn office_path(relative: &str) -> Result<WorkspaceRelativePath> {
    let invalid = || ServiceError::new("office_path_invalid");
    let path = WorkspaceRelativePath::parse(relative).map_err(|_| invalid())?;
    if relative != path.as_str()
        || path.segments().any(|part| {
            let stem = part.split('.').next().unwrap_or("").to_ascii_uppercase();
            let device = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
                || ["COM", "LPT"].iter().any(|prefix| {
                    stem.strip_prefix(prefix).is_some_and(|suffix| {
                        matches!(
                            suffix,
                            "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                        )
                    })
                });
            part.starts_with('.')
                || part.ends_with(['.', ' '])
                || part.len() > 240
                || part.contains([':', '<', '>', '"', '|', '?', '*'])
                || part.chars().any(char::is_control)
                || device
        })
    {
        return Err(invalid());
    }
    Ok(path)
}
fn verify_directory(path: &Path, id: &str) -> Result<()> {
    let observed = platform::symlink_metadata_with_stable_identity(path).map_err(failed)?;
    if !observed.metadata.is_dir()
        || observed.stable_identity != id
        || path.canonicalize().map_err(failed)? != path
    {
        return Err(conflict());
    }
    Ok(())
}
fn read_file(path: &Path) -> Result<(Vec<u8>, String)> {
    read_file_with_handle(path, None)
}

fn read_file_with_handle(path: &Path, locked: Option<&fs::File>) -> Result<(Vec<u8>, String)> {
    let before = platform::symlink_metadata_with_stable_identity(path).map_err(failed)?;
    if !before.metadata.is_file()
        || before.metadata.len() > MAX_BYTES
        || platform::is_cloud_placeholder_file(&before.metadata)
    {
        return Err(ServiceError::new(
            "office_file_not_materialized_or_too_large",
        ));
    }
    let opened_file;
    let mut file = match locked {
        Some(file) => file,
        None => {
            opened_file = platform::open_regular_file_no_follow(path, false).map_err(failed)?;
            &opened_file
        }
    };
    let opened = platform::opened_file_metadata_with_stable_identity(file).map_err(failed)?;
    if opened.stable_identity != before.stable_identity {
        return Err(conflict());
    }
    let mut bytes = Vec::new();
    file.rewind().map_err(failed)?;
    file.take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(failed)?;
    let after = platform::symlink_metadata_with_stable_identity(path).map_err(failed)?;
    if after.stable_identity != opened.stable_identity
        || before.metadata.modified().map_err(failed)?
            != after.metadata.modified().map_err(failed)?
        || after.metadata.len() != bytes.len() as u64
        || bytes.len() as u64 > MAX_BYTES
    {
        return Err(conflict());
    }
    Ok((bytes, after.stable_identity))
}
impl AppServerServices {
    fn office_target(&mut self, scope: &Scope, relative: &str) -> Result<Target> {
        self.validate_office_scope(scope)?;
        let relative = office_path(relative)?;
        let ws = self
            .persistence_mut()?
            .transact(|repo| repo.workspace(&WorkspaceId::new(&scope.workspace_id)))
            .map_err(|_| ServiceError::new("workspace_state_failed"))?
            .ok_or_else(|| ServiceError::new("workspace_not_found"))?;
        if ws.workspace_kind.as_str() != "local" {
            return Err(ServiceError::new("workspace_kind_unsupported"));
        }
        if !matches!(
            Path::new(relative.as_str())
                .extension()
                .and_then(|s| s.to_str())
                .map(str::to_ascii_lowercase)
                .as_deref(),
            Some("docx" | "xlsx" | "pptx")
        ) {
            return Err(ServiceError::new("office_format_invalid"));
        }
        let root = PathBuf::from(ws.local_root)
            .canonicalize()
            .map_err(failed)?;
        let root_id = ws.local_root_identity.ok_or_else(conflict)?;
        verify_directory(&root, &root_id)?;
        let path = root.join(relative.as_str());
        let parent = path.parent().ok_or_else(conflict)?;
        let parent_id = platform::symlink_metadata_with_stable_identity(parent)
            .map_err(failed)?
            .stable_identity;
        verify_directory(parent, &parent_id)?;
        Ok(Target {
            path,
            root,
            root_id,
            parent_id,
        })
    }
    pub(super) fn office_read(&mut self, p: &Read, _: i64) -> Result<Value> {
        let target = self.office_target(&p.scope, &p.relative_path)?;
        let (bytes, id) = read_file(&target.path)?;
        verify_directory(&target.root, &target.root_id)?;
        verify_directory(
            target.path.parent().ok_or_else(conflict)?,
            &target.parent_id,
        )?;
        Ok(
            json!({"name":p.relative_path,"revision":1,"identity":id,"digest":digest(&bytes),"contentBase64":STANDARD.encode(bytes)}),
        )
    }
    pub(super) fn office_status(&mut self, p: &Status, _: i64) -> Result<Value> {
        let op = Uuid::parse_str(&p.operation_id)
            .map_err(|_| ServiceError::new("office_operation_id_invalid"))?;
        let target = self.office_target(&p.scope, &p.relative_path)?;
        let record = self
            .data_dir
            .as_ref()
            .ok_or_else(conflict)?
            .join("office-operations")
            .join(format!("{op}.json"));
        if !record.try_exists().map_err(failed)? {
            return Ok(json!({"operationId":p.operation_id,"state":"unknown"}));
        }
        let j: Journal =
            serde_json::from_slice(&fs::read(&record).map_err(failed)?).map_err(|_| conflict())?;
        if j.workspace != p.scope.workspace_id
            || j.project != p.scope.project_id
            || j.relative != p.relative_path
            || j.root != target.root_id
            || j.parent != target.parent_id
        {
            return Err(conflict());
        }
        let current_matches = target.path.try_exists().map_err(failed)? && {
            let (b, id) = read_file(&target.path)?;
            id == j.candidate_identity && digest(&b) == j.digest
        };
        Ok(
            if current_matches
                || record
                    .with_extension("committed")
                    .try_exists()
                    .map_err(failed)?
            {
                json!({"operationId":p.operation_id,"state":"committed","currentMatches":current_matches,"verification":j.verification,"file":{"source":"local","workspaceId":p.scope.workspace_id,"relativePath":p.relative_path,"digest":j.digest}})
            } else {
                json!({"operationId":p.operation_id,"state":"unconfirmed","candidateDigest":j.digest})
            },
        )
    }
    pub(super) fn office_recover(&mut self, p: &Recover, now: i64) -> Result<Value> {
        let op = Uuid::parse_str(&p.operation_id)
            .map_err(|_| ServiceError::new("office_operation_id_invalid"))?;
        self.office_target(&p.scope, &p.relative_path)?;
        let file = self
            .data_dir
            .as_ref()
            .ok_or_else(|| ServiceError::new("persistence_unavailable"))?
            .join("office-operations")
            .join(format!("{op}.json"));
        if !file.try_exists().map_err(failed)? {
            return Ok(Value::Null);
        }
        let j: Journal =
            serde_json::from_slice(&fs::read(&file).map_err(failed)?).map_err(|_| conflict())?;
        if j.workspace != p.scope.workspace_id
            || j.project != p.scope.project_id
            || j.relative != p.relative_path
            || j.request != p.request_digest
        {
            return Err(ServiceError::new("office_operation_reused"));
        }
        self.office_commit(
            &Submit {
                scope: p.scope.clone(),
                relative_path: p.relative_path.clone(),
                operation_id: p.operation_id.clone(),
                request_digest: p.request_digest.clone(),
                expected_digest: j.previous_digest,
                expected_identity: j.previous_identity,
                content_base64: String::new(),
                verification: None,
            },
            now,
        )
    }
    pub(super) fn office_commit(&mut self, p: &Submit, _: i64) -> Result<Value> {
        let op = Uuid::parse_str(&p.operation_id)
            .map_err(|_| ServiceError::new("office_operation_id_invalid"))?;
        if p.request_digest.len() != 64
            || !p.request_digest.bytes().all(|b| b.is_ascii_hexdigit())
            || p.expected_digest.is_some() != p.expected_identity.is_some()
        {
            return Err(conflict());
        }
        let target = self.office_target(&p.scope, &p.relative_path)?;
        let dir = target.path.parent().ok_or_else(conflict)?;
        let records = self
            .data_dir
            .as_ref()
            .ok_or_else(|| ServiceError::new("persistence_unavailable"))?
            .join("office-operations");
        security::ensure_restricted_directory(&records).map_err(failed)?;
        let journal_path = records.join(format!("{op}.json"));
        let metadata = target.root.join(".cilai");
        let mark = platform::symlink_metadata_with_stable_identity(&metadata).map_err(failed)?;
        verify_directory(&metadata, &mark.stable_identity)?;
        let work = metadata.join("office-transactions");
        security::ensure_restricted_directory(&work).map_err(failed)?;
        let work_id = platform::symlink_metadata_with_stable_identity(&work)
            .map_err(failed)?
            .stable_identity;
        verify_directory(&work, &work_id)?;
        let candidate = work.join(format!("{op}.candidate"));
        let previous = work.join(format!("{op}.previous"));
        let journal = if journal_path.try_exists().map_err(failed)? {
            let j: Journal = serde_json::from_slice(&fs::read(&journal_path).map_err(failed)?)
                .map_err(|_| conflict())?;
            if j.workspace != p.scope.workspace_id
                || j.project != p.scope.project_id
                || j.relative != p.relative_path
                || j.request != p.request_digest
                || j.root != target.root_id
                || j.parent != target.parent_id
                || j.previous_digest != p.expected_digest
                || j.previous_identity != p.expected_identity
            {
                return Err(ServiceError::new("office_operation_reused"));
            }
            j
        } else {
            if p.content_base64.len() as u64 > MAX_BYTES.div_ceil(3) * 4 {
                return Err(ServiceError::new("office_file_too_large"));
            }
            let bytes = STANDARD
                .decode(&p.content_base64)
                .map_err(|_| ServiceError::new("office_content_invalid"))?;
            if !bytes.starts_with(b"PK\x03\x04") || bytes.len() as u64 > MAX_BYTES {
                return Err(ServiceError::new("office_content_invalid"));
            }
            if let Some(old) = &p.expected_digest {
                let (original, id) = read_file(&target.path)?;
                if &digest(&original) != old || Some(&id) != p.expected_identity.as_ref() {
                    return Err(conflict());
                }
            } else if target.path.try_exists().map_err(failed)? {
                return Err(ServiceError::new("office_file_already_exists"));
            }
            // 日志尚未发布时，只有项目私有暂存区内的候选可以重建；原件尚未移动。
            if previous.try_exists().map_err(failed)? {
                return Err(conflict());
            }
            if candidate.try_exists().map_err(failed)? {
                security::verify_restricted_path(&candidate, false).map_err(failed)?;
                fs::remove_file(&candidate).map_err(failed)?;
            }
            let mut temp = security::create_new_restricted_file(&candidate).map_err(failed)?;
            let identity = platform::opened_file_metadata_with_stable_identity(&temp)
                .map_err(failed)?
                .stable_identity;
            temp.write_all(&bytes)
                .and_then(|()| temp.sync_all())
                .map_err(failed)?;
            if p.verification.as_ref().is_some_and(|v| {
                v["digest"] != digest(&bytes) || v.to_string().len() > 4 * 1024 * 1024
            }) {
                return Err(ServiceError::new("office_verification_invalid"));
            }
            let j = Journal {
                verification: p.verification.clone(),
                candidate_identity: identity,
                workspace: p.scope.workspace_id.clone(),
                project: p.scope.project_id.clone(),
                relative: p.relative_path.clone(),
                request: p.request_digest.clone(),
                root: target.root_id.clone(),
                parent: target.parent_id.clone(),
                digest: digest(&bytes),
                previous_digest: p.expected_digest.clone(),
                previous_identity: p.expected_identity.clone(),
            };
            let staging = records.join(format!("{op}-{}.tmp", Uuid::new_v4()));
            let mut file = security::create_new_restricted_file(&staging).map_err(failed)?;
            file.write_all(&serde_json::to_vec(&j).map_err(|_| conflict())?)
                .and_then(|()| file.sync_all())
                .map_err(failed)?;
            fs::hard_link(&staging, &journal_path).map_err(failed)?;
            drop(file);
            fs::remove_file(&staging).map_err(failed)?;
            platform::sync_directory(&work).map_err(failed)?;
            platform::sync_directory(&records).map_err(failed)?;
            j
        };
        let receipt = || json!({"status":"succeeded","verification":journal.verification,"operationId":p.operation_id,"file":{"source":"local","workspaceId":p.scope.workspace_id,"relativePath":p.relative_path,"digest":journal.digest}});
        verify_directory(&target.root, &journal.root)?;
        verify_directory(dir, &journal.parent)?;
        verify_directory(&work, &work_id)?;
        let is_candidate = |path: &Path| -> Result<bool> {
            let (bytes, id) = read_file(path)?;
            Ok(id == journal.candidate_identity && digest(&bytes) == journal.digest)
        };
        let clean_staging = |locked: Option<&fs::File>| -> Result<()> {
            if candidate.try_exists().map_err(failed)? && is_candidate(&candidate)? {
                fs::remove_file(&candidate).map_err(failed)?;
            }
            if previous.try_exists().map_err(failed)? {
                let (bytes, id) = read_file_with_handle(&previous, locked)?;
                if journal.previous_identity.as_ref() != Some(&id)
                    || journal.previous_digest.as_ref() != Some(&digest(&bytes))
                {
                    return Err(conflict());
                }
                fs::remove_file(&previous).map_err(failed)?;
            }
            platform::sync_directory(&work).map_err(failed)?;
            platform::sync_directory(dir).map_err(failed)
        };
        let committed = journal_path.with_extension("committed");
        let current_matches =
            target.path.try_exists().map_err(failed)? && is_candidate(&target.path)?;
        if committed.try_exists().map_err(failed)? {
            let mut result = receipt();
            if !current_matches {
                result["currentMatches"] = json!(false);
            }
            clean_staging(None)?;
            return Ok(result);
        }
        let finish = |locked: Option<&fs::File>| -> Result<Value> {
            platform::sync_directory(dir).map_err(failed)?;
            fs::hard_link(&journal_path, &committed).map_err(failed)?;
            platform::sync_directory(&records).map_err(failed)?;
            clean_staging(locked)?;
            Ok(receipt())
        };
        if current_matches {
            return finish(None);
        }
        if !is_candidate(&candidate)? {
            return Err(conflict());
        }
        if journal.previous_digest.is_some() {
            let leaf = target
                .path
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(conflict)?;
            if [format!("~${leaf}"), format!(".~lock.{leaf}#")]
                .iter()
                .any(|name| dir.join(name).try_exists().unwrap_or(true))
            {
                return Err(ServiceError::new("office_file_locked"));
            }
        }
        let mut locked = None;
        if let Some(old) = &journal.previous_digest {
            let source = if previous.try_exists().map_err(failed)? {
                &previous
            } else {
                &target.path
            };
            let file = platform::open_regular_file_no_follow(source, false).map_err(failed)?;
            file.try_lock().map_err(|_| conflict())?;
            let (bytes, id) = read_file_with_handle(source, Some(&file))?;
            if &digest(&bytes) != old || journal.previous_identity.as_ref() != Some(&id) {
                return Err(conflict());
            }
            if source != &previous {
                fs::rename(&target.path, &previous).map_err(failed)?;
                let captured = read_file_with_handle(&previous, Some(&file))?;
                if captured.1 != id || &digest(&captured.0) != old {
                    fs::hard_link(&previous, &target.path).map_err(|_| conflict())?;
                    return Err(conflict());
                }
            }
            locked = Some(file);
        }
        if let Err(error) = fs::hard_link(&candidate, &target.path) {
            if previous.try_exists().map_err(failed)?
                && !target.path.try_exists().map_err(failed)?
            {
                fs::hard_link(&previous, &target.path).map_err(failed)?;
            }
            return Err(if error.kind() == std::io::ErrorKind::AlreadyExists {
                conflict()
            } else {
                failed(error)
            });
        }
        finish(locked.as_ref())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        SqlitePersistence,
        workspace::{create_preflighted_local_workspace, local_workspace_command},
    };

    #[test]
    fn authorized_project_create_edit_replay_and_external_conflict() {
        let root = std::env::temp_dir().join(format!("office-project-{}", Uuid::new_v4()));
        let data = root.join("data");
        let project = root.join("project");
        fs::create_dir_all(&project).unwrap();
        fs::create_dir(&data).unwrap();
        let mut store = SqlitePersistence::open(&data.join("db"), "0.1.0").unwrap();
        create_preflighted_local_workspace(
            &mut store,
            &project,
            std::slice::from_ref(&data),
            local_workspace_command("w", "w", "s", "e", "c", "desktop", 1),
        )
        .unwrap();
        let mut services = AppServerServices::new(Some(store));
        services.data_dir = Some(data);
        let project_id = services
            .project_create(
                &contexthub_protocol::ProjectCreateParams {
                    workspace_id: None,
                    workspace_ids: vec!["w".into()],
                    team_space_ids: Vec::new(),
                    display_name: "本地 Office".into(),
                    goal: "保存与对账".into(),
                    client_operation_id: "office-fixture-project".into(),
                    request_fingerprint: "office-fixture-project".into(),
                },
                "desktop",
                1,
            )
            .unwrap()
            .project
            .project_id;
        let (plugin_owner, _, plugin_revision) = services
            .persistence()
            .unwrap()
            .office_plugin_state()
            .unwrap();
        let scope = Scope {
            workspace_id: "w".into(),
            project_id,
            plugin_owner,
            plugin_revision,
        };
        let mut p = Submit {
            verification: None,
            scope: scope.clone(),
            relative_path: "月报.docx".into(),
            operation_id: Uuid::new_v4().to_string(),
            request_digest: "a".repeat(64),
            content_base64: STANDARD.encode(b"PK\x03\x04sample1"),
            expected_digest: None,
            expected_identity: None,
        };
        let saved = services.office_commit(&p, 1).unwrap();
        let recover = Recover {
            scope: scope.clone(),
            relative_path: p.relative_path.clone(),
            operation_id: p.operation_id.clone(),
            request_digest: p.request_digest.clone(),
        };
        assert_eq!(services.office_recover(&recover, 2).unwrap(), saved);
        p.operation_id = Uuid::new_v4().to_string();
        assert_eq!(
            services.office_commit(&p, 2).unwrap_err().reason,
            "office_file_already_exists"
        );
        let input = Read {
            scope: scope.clone(),
            relative_path: p.relative_path.clone(),
        };
        let old = services.office_read(&input, 3).unwrap();
        p.operation_id = Uuid::new_v4().to_string();
        p.expected_digest = old["digest"].as_str().map(str::to_owned);
        p.expected_identity = old["identity"].as_str().map(str::to_owned);
        p.content_base64 = STANDARD.encode(b"PK\x03\x04sample2");
        let lock = project.join("~$月报.docx");
        fs::write(&lock, b"open elsewhere").unwrap();
        assert_eq!(
            services.office_commit(&p, 4).unwrap_err().reason,
            "office_file_locked"
        );
        assert_eq!(
            fs::read(project.join("月报.docx")).unwrap(),
            b"PK\x03\x04sample1"
        );
        fs::remove_file(lock).unwrap();
        services.office_commit(&p, 4).unwrap();
        let history = services.office_recover(&recover, 5).unwrap();
        assert_eq!(history["currentMatches"], false);
        assert_eq!(history["file"]["digest"], saved["file"]["digest"]);
        let old_status = services
            .office_status(
                &Status {
                    scope: scope.clone(),
                    relative_path: recover.relative_path.clone(),
                    operation_id: recover.operation_id.clone(),
                },
                5,
            )
            .unwrap();
        assert_eq!(old_status["state"], "committed");
        assert_eq!(old_status["currentMatches"], false);

        assert_eq!(
            fs::read(project.join("月报.docx")).unwrap(),
            b"PK\x03\x04sample2"
        );
        p.operation_id = Uuid::new_v4().to_string();
        assert!(services.office_commit(&p, 5).is_err());
        let outside = Read {
            scope: scope.clone(),
            relative_path: "../月报.docx".into(),
        };
        assert!(services.office_read(&outside, 5).is_err());
        assert!(office_path(".cilai/secret.xlsx").is_err());
        assert!(office_path("report.xlsx:stream").is_err());
        let mut wrong_project = scope.clone();
        wrong_project.project_id = "not-the-authorized-project".into();
        assert!(
            services
                .office_read(
                    &Read {
                        scope: wrong_project,
                        relative_path: p.relative_path.clone()
                    },
                    5
                )
                .is_err()
        );
        services
            .set_office_plugin_state(
                &SetPluginState {
                    owner: scope.plugin_owner.clone(),
                    expected_revision: scope.plugin_revision,
                    enabled: false,
                },
                6,
            )
            .unwrap();
        services
            .set_office_plugin_state(
                &SetPluginState {
                    owner: scope.plugin_owner,
                    expected_revision: scope.plugin_revision + 1,
                    enabled: true,
                },
                7,
            )
            .unwrap();
        assert!(services.office_read(&input, 8).is_err());
        assert!(services.office_recover(&recover, 8).is_err());
        let paths = fs::read_dir(&project)
            .unwrap()
            .map(|f| f.unwrap().file_name())
            .collect::<Vec<_>>();
        assert!(
            paths
                .iter()
                .all(|name| name == "月报.docx" || name == ".cilai")
        );
        drop(services);
        fs::remove_dir_all(root).unwrap();
    }
}
