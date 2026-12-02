import { useId, useState, type MouseEvent } from "react";
import { artifactFileName, type ConversationArtifact } from "./ai-artifacts";
import { ChevronIcon, FileChangeActivityIcon } from "./conversation-icons";
import { workspacePathsEqual } from "./workspace-path";

function artifactPathLabel(path: string, workspaceRoot?: string) {
  const normalized = path.replaceAll("\\", "/");
  const root = workspaceRoot?.replaceAll("\\", "/").replace(/\/+$/, "");
  const prefix = `${root}/`;
  const relative = workspaceRoot && workspacePathsEqual(normalized.slice(0, prefix.length), prefix, workspaceRoot)
    ? normalized.slice(prefix.length) : normalized;
  const directories = relative.split("/").slice(0, -1).filter(Boolean);
  const absolute = relative.startsWith("/") || /^[a-z]:\//i.test(relative);
  const directory = !directories.length ? "" : absolute
    ? `…/${directories.at(-1)}/`
    : directories.length > 2 ? `${directories[0]}/…/${directories.at(-1)}/` : `${directories.join("/")}/`;
  const name = artifactFileName(path);
  const dot = name.lastIndexOf(".");
  return { directory, stem: dot > 0 ? name.slice(0, dot) : name, extension: dot > 0 ? name.slice(dot) : "" };
}

export function ConversationFileArtifacts({ artifacts, workspaceRoot, onOpen, onContext }: {
  artifacts: ConversationArtifact[];
  workspaceRoot?: string;
  onOpen: (artifact: ConversationArtifact) => void;
  onContext: (event: MouseEvent, artifact: ConversationArtifact) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const listId = useId();
  const collapsible = artifacts.length > 1;
  const listVisible = !collapsible || expanded;
  return <section aria-label="本次运行文件" className="ai-run-artifacts">
    <header className="ai-run-artifacts-header">
      <div className="ai-run-artifacts-summary"><span className="ai-run-artifacts-icon"><FileChangeActivityIcon/></span><strong>已生成 {artifacts.length} 个文件</strong></div>
      {collapsible ? <button aria-controls={listId} aria-expanded={expanded} aria-label={`${expanded ? "收起" : "展开"}文件列表`} className="ai-run-artifacts-toggle" onClick={() => setExpanded(value => !value)} title={expanded ? "收起" : "展开"} type="button"><ChevronIcon direction={expanded ? "down" : "right"}/></button> : null}
    </header>
    <div className="ai-run-artifacts-list" hidden={!listVisible} id={listId}>
      {artifacts.map(artifact => {
        const path = artifact.path!;
        const label = artifactPathLabel(path, workspaceRoot);
        return <button aria-label={`打开文件 ${artifactFileName(path)}`} key={artifact.artifactId} onClick={() => onOpen(artifact)} onContextMenu={event => onContext(event, artifact)} title={path} type="button">
          <span className="ai-run-artifact-path">
            {label.directory ? <span className="ai-run-artifact-directory">{label.directory}</span> : null}
            <strong className="ai-run-artifact-name"><span>{label.stem}</span><span className="ai-run-artifact-extension">{label.extension}</span></strong>
          </span>
          <ChevronIcon direction="right"/>
        </button>;
      })}
    </div>
  </section>;
}
