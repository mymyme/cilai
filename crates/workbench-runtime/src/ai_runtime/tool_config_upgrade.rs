use super::{
    Conversation, ManagerState, MessageAttachment, SpawnModelHarnessInput, history_migration,
};
use crate::{context_import, persistent_threads, workbench_result};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;

pub(super) fn desired_version(conversation: &Conversation) -> i64 {
    if super::personal_assistant::is_conversation(conversation) {
        5
    } else {
        workbench_result::TOOL_CONFIG_VERSION
    }
}

pub(super) fn prepare(
    state: &ManagerState,
    data_dir: &Path,
    conversation: &Conversation,
    input: &mut SpawnModelHarnessInput,
) -> Result<(), String> {
    let journal = input.persistent_thread.journal.state()?;
    prepare_with_journal(state, data_dir, conversation, input, &journal)
}

pub(super) fn prepare_with_journal(
    state: &ManagerState,
    data_dir: &Path,
    conversation: &Conversation,
    input: &mut SpawnModelHarnessInput,
    journal: &serde_json::Value,
) -> Result<(), String> {
    let plan = &mut input.persistent_thread;
    let native = persistent_threads::validate_binding(journal, &plan.journal.owner_instance_id)?;
    if native != plan.native_thread_id {
        return Err("thread_binding_conflict".into());
    }
    let desired = desired_version(conversation);
    plan.tool_config_version = desired;
    let Some(native) = native else {
        return Ok(());
    };
    let version = journal["binding"]["toolConfigVersion"]
        .as_i64()
        .ok_or("ai_thread_tool_config_invalid")?;
    if !(0..=desired).contains(&version) {
        return Err("ai_thread_tool_config_invalid".into());
    }
    if plan.cross_runtime_fork {
        if version < desired {
            plan.tool_config_upgrade = Some(upgrade_registration(
                journal,
                &plan.workbench_history,
                &plan.history,
            )?);
        }
        return Ok(());
    }
    let repairing_images = version == desired && !plan.workbench_history_fork;
    if repairing_images
        && (plan.fork_before_turn_id.is_some() || !projected_history_binding(journal, &native))
    {
        return Ok(());
    }
    let source = prior_state(
        &state.persisted,
        &conversation.conversation_id,
        &input.run_id,
    )?;
    let current_images: HashSet<_> = input
        .attachments
        .iter()
        .map(|attachment| attachment.path.as_path())
        .collect();
    let images =
        historical_image_attachments(&source, &conversation.conversation_id, &current_images);
    if version == desired && images.is_empty() {
        return Ok(());
    }
    if repairing_images {
        let imported =
            super::service_for_runtime_scope(state, &journal["binding"]["runtimeScope"])?
                .stored_imported_turns(&native)?;
        if imported.is_none_or(|turns| !has_missing_images(&turns, &images)) {
            return Ok(());
        }
    }
    let generation = journal["binding"]["generation"]
        .as_i64()
        .filter(|v| *v > 0)
        .ok_or("thread_binding_invalid")?;
    let mut turns = if plan.workbench_history_fork {
        plan.workbench_history.clone()
    } else {
        let history = history_migration::plan(&source, &conversation.conversation_id, data_dir)?;
        let mut turns = history["turns"]
            .as_array()
            .ok_or("ai_context_import_invalid")?
            .clone();
        if let Some(before) = &plan.fork_before_turn_id {
            truncate_to_previous_turns(&mut turns, journal, generation, &native, before)?;
        }
        turns
    };
    for turn in &mut turns {
        let messages = turn["messages"]
            .as_array_mut()
            .ok_or("ai_context_import_messages_invalid")?;
        for message in messages {
            if let Some(attachments) = message["id"].as_str().and_then(|id| images.get(id)) {
                message["imageAttachments"] = json!(attachments);
            } else if let Some(object) = message.as_object_mut() {
                object.remove("imageAttachments");
            }
        }
    }
    let (_, items) = context_import::project(&turns, Some(data_dir))
        .map_err(|error| super::persistent_thread_error_message(&error).unwrap_or(error))?;
    plan.workbench_history = turns;
    plan.history = items;
    plan.workbench_history_fork = true;
    plan.tool_config_upgrade = Some(upgrade_registration(
        journal,
        &plan.workbench_history,
        &plan.history,
    )?);
    Ok(())
}

fn upgrade_registration(
    journal: &Value,
    transcript: &[Value],
    context: &[Value],
) -> Result<persistent_threads::ToolConfigUpgrade, String> {
    let generation = journal["binding"]["generation"]
        .as_i64()
        .filter(|value| *value > 0)
        .ok_or("thread_binding_invalid")?;
    let revision = journal["binding"]["bindingRevision"]
        .as_i64()
        .filter(|value| *value > 0)
        .ok_or("thread_binding_invalid")?;
    Ok(persistent_threads::ToolConfigUpgrade {
        source_generation: generation,
        source_binding_revision: revision,
        history_digest: persistent_threads::digest(
            &json!({"display": transcript, "items": context}),
        ),
    })
}

fn truncate_to_previous_turns(
    turns: &mut Vec<Value>,
    journal: &Value,
    generation: i64,
    native: &str,
    before: &str,
) -> Result<(), String> {
    let operations = journal["operations"]
        .as_array()
        .ok_or("thread_journal_invalid")?;
    let runs = operations
        .iter()
        .filter(|op| {
            op["state"] == "acknowledged"
                && op["generation"] == generation
                && op["receipt"]["nativeThreadId"] == native
                && op["receipt"]["nativeTurnId"] == before
                && matches!(op["request"]["kind"].as_str(), Some("send" | "steer"))
        })
        .filter_map(|op| op["request"]["runId"].as_str())
        .collect::<HashSet<_>>();
    if runs.len() != 1 {
        return Err("thread_edit_prefix_unavailable".into());
    }
    let position = turns
        .iter()
        .position(|turn| turn["id"].as_str().is_some_and(|id| runs.contains(id)))
        .ok_or("thread_edit_prefix_unavailable")?;
    turns.truncate(position);
    Ok(())
}

fn projected_history_binding(journal: &Value, native: &str) -> bool {
    journal["operations"].as_array().is_some_and(|operations| {
        operations.iter().any(|operation| {
            operation["state"] == "acknowledged"
                && operation["request"]["kind"] == "fork"
                && operation["receipt"]["nativeThreadId"] == native
        })
    })
}

fn historical_image_attachments<'a>(
    state: &'a super::PersistedAiState,
    conversation_id: &str,
    current_images: &HashSet<&Path>,
) -> HashMap<&'a str, Vec<&'a MessageAttachment>> {
    let superseded: HashSet<_> = state
        .runs
        .iter()
        .filter(|run| run.conversation_id == conversation_id && run.superseded)
        .map(|run| run.run_id.as_str())
        .collect();
    state
        .messages
        .iter()
        .filter(|message| {
            message.conversation_id == conversation_id
                && message.role == "user"
                && !message
                    .run_id
                    .as_deref()
                    .is_some_and(|id| superseded.contains(id))
        })
        .filter_map(|message| {
            let images: Vec<_> = message
                .attachments
                .iter()
                .filter(|attachment| {
                    attachment.media_type == "image"
                        && !current_images.contains(Path::new(&attachment.local_path))
                })
                .collect();
            (!images.is_empty()).then_some((message.message_id.as_str(), images))
        })
        .collect()
}

fn has_missing_images(turns: &[Value], images: &HashMap<&str, Vec<&MessageAttachment>>) -> bool {
    turns
        .iter()
        .filter_map(|turn| turn["messages"].as_array())
        .flatten()
        .any(|message| {
            message.get("imageAttachments").is_none()
                && message["id"]
                    .as_str()
                    .is_some_and(|id| images.contains_key(id))
        })
}

fn prior_state(
    state: &super::PersistedAiState,
    conversation: &str,
    current_run: &str,
) -> Result<super::PersistedAiState, String> {
    let mut source = state.clone();
    let current = source
        .runs
        .iter()
        .position(|run| run.run_id == current_run && run.conversation_id == conversation)
        .ok_or("agent_run_not_found")?;
    let excluded = source.runs[current..]
        .iter()
        .filter(|run| run.conversation_id == conversation)
        .map(|run| run.run_id.clone())
        .collect::<HashSet<_>>();
    source.runs.retain(|run| !excluded.contains(&run.run_id));
    source.messages.retain(|message| {
        message.conversation_id != conversation
            || message
                .run_id
                .as_ref()
                .is_none_or(|id| !excluded.contains(id))
    });
    Ok(source)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn run(id: &str, conversation: &str) -> super::super::AgentRun {
        serde_json::from_value(json!({"runId":id,"conversationId":conversation,"agentId":"agent","inputMessageId":format!("m-{id}"),"provider":"codex","executionTarget":"model","status":"completed","startedAt":1})).unwrap()
    }
    fn message(id: &str, conversation: &str) -> super::super::ConversationMessage {
        serde_json::from_value(json!({"messageId":format!("m-{id}"),"conversationId":conversation,"role":"user","content":format!("原文 {id}\nUnicode保持"),"runId":id,"createdAt":1})).unwrap()
    }
    #[test]
    fn queued_upgrade_uses_all_finished_predecessors_and_excludes_current_and_later_inputs_only_in_same_conversation()
     {
        let order = [
            ("a0", "a"),
            ("b0", "b"),
            ("a1", "a"),
            ("a2", "a"),
            ("b1", "b"),
        ];
        let state = super::super::PersistedAiState {
            runs: order.iter().map(|(i, c)| run(i, c)).collect(),
            messages: order.iter().map(|(i, c)| message(i, c)).collect(),
            ..Default::default()
        };
        let source = prior_state(&state, "a", "a1").unwrap();
        assert_eq!(
            source
                .runs
                .iter()
                .map(|r| r.run_id.as_str())
                .collect::<Vec<_>>(),
            ["a0", "b0", "b1"]
        );
        assert_eq!(source.messages[0], state.messages[0]);
        assert_eq!(source.messages[1], state.messages[1]);
        assert_eq!(source.messages[2], state.messages[4]);
        assert_eq!(state.runs.len(), 5);
        assert!(prior_state(&state, "b", "a1").is_err());
    }
    #[test]
    fn upgrade_history_preserves_original_message_ids_bytes_failures_and_valid_empty_final_phase() {
        let mut old = run("old", "a");
        old.status = "failed".into();
        old.error_reason = Some("original failure".into());
        let text = message("old", "a");
        let mut reply = text.clone();
        reply.role = "assistant".into();
        reply.message_id = "old-reply".into();
        reply.content = " 合法原文\n 结束 ".into();
        let state = super::super::PersistedAiState {
            runs: vec![old.clone(), run("new", "a")],
            messages: vec![text.clone(), reply.clone(), message("new", "a")],
            ..Default::default()
        };
        let source = prior_state(&state, "a", "new").unwrap();
        let history = history_migration::plan(&source, "a", Path::new("/synthetic")).unwrap();
        let (display, items) =
            context_import::project(history["turns"].as_array().unwrap(), None).unwrap();
        assert_eq!(display[0]["items"][0]["id"], text.message_id);
        assert_eq!(display[0]["items"][1]["id"], reply.message_id);
        assert_eq!(display[0]["items"][1]["text"], reply.content);
        assert!(items.iter().all(|item| item["role"] != "developer"));
        assert_eq!(source.runs[0], old);
    }
}
