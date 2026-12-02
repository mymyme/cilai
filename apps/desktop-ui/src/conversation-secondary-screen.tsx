import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import type { MessageSink } from "./app-message";
import { ContextMenu, openContextMenu, type ContextMenuState } from "./context-menu";
import { writeClipboard } from "./clipboard";
import type { WorkspaceFileItem, WorkspaceSummary } from "./generated/protocol";
import { CloseIcon, Folder, PanelToggleIcon } from "./icons";
import { PageVisibilityContext } from "./page-visibility";
import { invoke } from "./host";
import { LazyFileTree } from "./lazy-file-tree";
import { PaneDivider, type PaneSize } from "./pane-divider";
import { Select } from "./select";
import { describeServerError } from "./server-error";
import { hydrateFileForRead } from "./file-hydration";
import { indexWorkspacePath } from "./workspace-index";
import { loadWorkspaceFileSnapshot } from "./workspace-file-pages";
import { workspaceAbsolutePath } from "./workspace-path";
import "./conversation-secondary-screen.css";

const FilePreviewPane = lazy(() => import("./preview").then(module => ({ default: module.FilePreviewPane })));

export interface ConversationFileScope {
  conversationId: string;
  projectId: string | null;
  workspaceId: string | null;
}

export interface ConversationFileTarget {
  workspaceId: string;
  relativePath: string;
}

interface ScreenProps {
  open: boolean;
  showToolbar: boolean;
  browser: ReactNode;
  browserAvailable: boolean;
  browserActive: boolean;
  directoryOpen: boolean;
  fileActive: boolean;
  fileName: string | null;
  content: ReactNode;
  directory: ReactNode;
  canOpenDirectory: boolean;
  paneSize: PaneSize;
  onToggleDirectory: () => void;
  onSelectFile: () => void;
  onSelectBrowser: () => void;
  onClose: () => void;
}

export function ConversationSecondaryScreen(p: ScreenProps) {
  return <section id="conversation-secondary-screen" className="conversation-secondary-screen" data-open={p.open} aria-label="对话副屏">
    {p.open && p.showToolbar ? <>
      <PaneDivider {...p.paneSize} controls="conversation-secondary-screen" label="调整副屏宽度" side="left"/>
      <header className="conversation-secondary-tools">
        <div role="group" aria-label="副屏内容">
          {p.fileName ? <button type="button" aria-pressed={p.fileActive} title={p.fileName} onClick={p.onSelectFile}>{p.fileName}</button> : null}
          {p.browserAvailable ? <button type="button" aria-pressed={p.browserActive} onClick={p.onSelectBrowser}>浏览器</button> : null}
        </div>
        {p.canOpenDirectory ? <button type="button" aria-label={p.directoryOpen ? "收起文件目录" : "展开文件目录"}
          aria-controls="conversation-secondary-directory" aria-expanded={p.directoryOpen} onClick={p.onToggleDirectory}><PanelToggleIcon expanded={p.directoryOpen}/></button> : null}
        <button type="button" aria-label="收起副屏" onClick={p.onClose}><CloseIcon/></button>
      </header>
    </> : null}
    <div className="conversation-secondary-body" data-directory-only={!p.fileActive && !p.browserActive}>
      <div className="conversation-secondary-content">
        {p.browser}
        <div className="conversation-secondary-file-pane" hidden={!p.fileActive}>
          <PageVisibilityContext.Provider value={p.fileActive}>{p.content}</PageVisibilityContext.Provider>
        </div>
      </div>
      <aside id="conversation-secondary-directory" aria-label="项目文件目录" hidden={!p.directoryOpen}>{p.directory}</aside>
    </div>
  </section>;
}

export function ConversationFileDirectory(p: {
  workspaces: WorkspaceSummary[];
  workspace: WorkspaceSummary;
  file: WorkspaceFileItem | null;
  pendingPath: string | null;
  hostPlatform: string | null;
  onChooseWorkspace: (id: string) => void;
  onOpen: (target: ConversationFileTarget) => void;
  onMessage: MessageSink;
}) {
  const [showHidden, setShowHidden] = useState(false);
  const [menu, setMenu] = useState<ContextMenuState>(null);
  const open = (relativePath: string) => p.onOpen({ workspaceId: p.workspace.workspaceId, relativePath });
  return <>
    <header className="conversation-secondary-directory-heading">
      <Folder/>
      <Select ariaLabel="副屏工作区" value={p.workspace.workspaceId} options={p.workspaces.map(workspace => ({
        value: workspace.workspaceId, label: workspace.displayName,
      }))} onChange={p.onChooseWorkspace}/>
      <label><input checked={showHidden} type="checkbox" onChange={event => setShowHidden(event.currentTarget.checked)}/>显示隐藏项</label>
    </header>
    <LazyFileTree key={p.workspace.workspaceId} workspaceId={p.workspace.workspaceId} workspaceKind="local"
      indexedFiles={p.file ? [p.file] : []} showHidden={showHidden} selectedFileId={p.file?.localFileId ?? null}
      pendingPath={p.pendingPath}
      onFile={() => { if (p.file) open(p.file.relativePath); }} onUnindexedFile={open}
      onContext={(event, file) => setMenu(openContextMenu(event, [
        { label: "预览文件", onSelect: () => open(file.relativePath) },
        { label: "复制完整路径", onSelect: () => void writeClipboard(workspaceAbsolutePath(p.workspace.localRoot, file.relativePath, p.hostPlatform))
          .then(() => p.onMessage("路径已复制")).catch(error => p.onMessage(describeServerError(error), "error")) },
        { label: "用系统默认程序打开", onSelect: () => void invoke("workspace_open_item", { localRoot: p.workspace.localRoot, relativePath: file.relativePath, openMode: "default" })
          .catch(error => p.onMessage(describeServerError(error), "error")) },
      ]))}/>
    <ContextMenu state={menu} onClose={() => setMenu(null)}/>
  </>;
}

export function ConversationFilePreview(p: {
  workspace: WorkspaceSummary;
  file: WorkspaceFileItem;
  hostPlatform: string | null;
  serviceScope: string;
}) {
  const [source, setSource] = useState(false);
  const [hasView, setHasView] = useState(false);
  return <section className="conversation-secondary-file" aria-label="副屏文件">
    <header className="conversation-secondary-file-header">
      <strong title={workspaceAbsolutePath(p.workspace.localRoot, p.file.relativePath)}>{p.file.relativePath}</strong>
      {hasView ? <button type="button" onClick={() => setSource(value => !value)}>{source ? "预览" : "源码"}</button> : null}
    </header>
    <Suspense fallback={<p role="status">正在加载预览</p>}><FilePreviewPane workspaceId={p.workspace.workspaceId}
      workspaceKind="local" localRoot={p.workspace.localRoot} hostPlatform={p.hostPlatform} serviceScope={p.serviceScope}
      file={p.file} continuous view={source ? "source" : "rendered"} onViewAvailabilityChange={setHasView}/></Suspense>
  </section>;
}

export function useSecondaryFile(target: ConversationFileTarget | null, scope: string) {
  const key = target ? JSON.stringify([scope, target.workspaceId, target.relativePath]) : null;
  const [loaded, setLoaded] = useState<{ key: string; file?: WorkspaceFileItem; error?: unknown } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const targetRef = useRef(target);
  targetRef.current = target;
  useEffect(() => {
    const request = targetRef.current;
    if (!key || !request) return;
    const controller = new AbortController();
    const read = async () => {
      const { workspaceId, relativePath } = request;
      await hydrateFileForRead(workspaceId, relativePath, controller.signal, () => {});
      controller.signal.throwIfAborted();
      const index = await indexWorkspacePath(workspaceId, relativePath);
      controller.signal.throwIfAborted();
      const snapshot = await loadWorkspaceFileSnapshot(workspaceId, () => !controller.signal.aborted);
      const file = snapshot?.files.find(item => item.localFileId === index.localFileId);
      if (!file || file.presenceState !== "present") throw new Error("文件已不存在或无法打开。");
      return file;
    };
    void read()
      .then(file => { if (!controller.signal.aborted) setLoaded({ key, file }); })
      .catch(error => { if (!controller.signal.aborted) setLoaded({ key, error }); });
    return () => controller.abort();
  }, [key, attempt]);
  const current = loaded?.key === key ? loaded : null;
  return {
    file: current?.file ?? null,
    error: current?.error ?? null,
    retry: () => { setLoaded(null); setAttempt(value => value + 1); },
    pending: Boolean(target && !current),
  };
}
