import { useEffect, useRef, useState } from "react";
import type { MessageSink } from "./app-message";
import { rpc } from "./app-server-rpc";
import { describeServerError } from "./server-error";

type OfficePluginState = { owner: string; enabled: boolean; revision: number };

export function OfficePlugin({ active, onMessage }: { active: boolean; onMessage: MessageSink }) {
  const [state, setState] = useState<OfficePluginState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const generation = useRef(0);

  useEffect(() => {
    if (!active) return;
    const current = ++generation.current;
    setBusy(true);
    setError(null);
    void rpc<OfficePluginState>("office/pluginState", {}).then(result => {
      if (generation.current === current) setState(result);
    }).catch(reason => {
      if (generation.current === current) setError(describeServerError(reason));
    }).finally(() => {
      if (generation.current === current) setBusy(false);
    });
    return () => { ++generation.current; };
  }, [active, refresh]);

  const toggle = async () => {
    if (!state || busy || error) return;
    const current = generation.current;
    setBusy(true);
    try {
      const updated = await rpc<OfficePluginState>("office/setPluginState", {
        owner: state.owner, expectedRevision: state.revision, enabled: !state.enabled,
      });
      if (generation.current === current) setState(updated);
    } catch (reason) {
      if (generation.current === current) {
        setError(describeServerError(reason));
        onMessage(describeServerError(reason), "error");
      }
    } finally {
      if (generation.current === current) setBusy(false);
    }
  };

  return <section className="personal-capabilities office-plugin" aria-label="系统插件">
    <header><h3>系统插件</h3></header>
    <div className="office-plugin-row">
      <div><strong>Office 文档</strong><span>本地项目 · Word、Excel、PPT</span></div>
      {error
        ? <button className="applications-create" type="button" onClick={() => setRefresh(value => value + 1)}>重试</button>
        : state
          ? <button className="applications-create" type="button" role="switch" aria-label="Office 文档"
            aria-checked={state.enabled} disabled={busy} onClick={() => void toggle()}>{state.enabled ? "已启用" : "已停用"}</button>
          : <span role="status">正在读取</span>}
    </div>
    {error ? <p role="alert">{error}</p> : null}
  </section>;
}
