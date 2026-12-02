import { useState } from "react";
import { randomUuid } from "./uuid";
import { useModal } from "./use-modal";
import type { ProjectDeleteResult } from "./generated/protocol";
import { rpc, sha256 } from "./app-server-rpc";
import { describeServerError } from "./server-error";
import "./project-delete.css";
import type { MessageSink } from "./app-message";

/**
 * Deleting a project removes the process data the app accumulated — phases, tasks, deliverable
 * metadata, blockers and decisions — and releases the workspaces it held. Files on disk are never
 * touched, and the change history keeps its record of what happened.
 */
export function ProjectDeleteDialog(props: {
  projectId: string;
  displayName: string;
  taskTotal: number;
  deliverableTotal: number;
  attentionTotal: number;
  onDeleted: (result: ProjectDeleteResult) => void;
  onMessage: MessageSink;
  onCancel: () => void;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const modalRef = useModal<HTMLDivElement>({ onClose: props.onCancel, busy });

  const deleteProject = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const requestFingerprint = await sha256([props.projectId, props.displayName].join("\n"));
      const result = await rpc<ProjectDeleteResult>("project/delete", {
        projectId: props.projectId,
        clientOperationId: `desktop-delete-${randomUuid()}`,
        requestFingerprint,
      });
      props.onDeleted(result);
      props.onMessage(`项目「${props.displayName}」已删除。释放了 ${result.releasedWorkspaceIds.length} 个工作区，磁盘文件未改动。`, "info");
    } catch (error) {
      setError(describeServerError(error));
    } finally {
      setBusy(false);
    }
  };

  return <div className="project-delete-backdrop" ref={modalRef} role="dialog" aria-modal="true" aria-label="删除项目确认">
    <section className="project-delete-dialog">
      <h3>删除项目「{props.displayName}」</h3>
      <p className="project-delete-scope">将移除该项目的过程信息。</p>
      <ul className="project-delete-list">
        <li>{props.taskTotal} 个任务，以及它们所属的阶段与阶段计划</li>
        <li>{props.deliverableTotal} 个交付物的版本与验收记录</li>
        <li>{props.attentionTotal} 条阻塞、决策与异常</li>
        <li>该项目的 AI 会话任务关联和工作归类记录</li>
      </ul>
      <p className="project-delete-keep"><strong>磁盘文件、工作区、AI 对话正文和变更历史会保留。</strong>你仍可浏览工作区文件，也可将工作区加入其他项目。</p>
      {error ? <p className="workbench-operation-error" role="alert">{error}</p> : null}
      <div className="project-delete-actions">
        <button autoFocus disabled={busy} onClick={props.onCancel} type="button">取消</button>
        <button className="danger" disabled={busy} onClick={() => void deleteProject()} type="button">
          {busy ? "正在删除…" : "确认删除"}
        </button>
      </div>
    </section>
  </div>;
}
