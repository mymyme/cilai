import { useEffect, useEffectEvent, useState } from "react";
import type { MessageSink, MessageTone } from "./app-message";
import { ContextMenu, openContextMenu, type ContextMenuState } from "./context-menu";
import { copyImageMenuItem, displayedImage } from "./image-clipboard";
import { createPortal } from "./page-portal";

export function ImageContextMenu({ onMessage }: { onMessage: MessageSink }) {
  const [menu, setMenu] = useState<{ state: ContextMenuState; dialog: HTMLElement | null } | null>(null);
  const [feedback, setFeedback] = useState<{ dialog: HTMLElement; message: string; tone: MessageTone } | null>(null);
  const open = useEffectEvent((event: MouseEvent) => {
    const image = event.target;
    if (!(image instanceof HTMLImageElement) || !image.hasAttribute("data-copyable-image")) return;
    const dialog = image.closest<HTMLElement>('[aria-modal="true"]');
    setFeedback(null);
    const item = copyImageMenuItem(displayedImage(image), (message, tone = "info") => {
      if (dialog?.isConnected) setFeedback({ dialog, message, tone });
      else onMessage(message, tone);
    });
    setMenu({ dialog, state: openContextMenu(event, [item]) });
  });

  useEffect(() => {
    const onContextMenu = (event: MouseEvent) => open(event);
    window.addEventListener("contextmenu", onContextMenu);
    return () => window.removeEventListener("contextmenu", onContextMenu);
  }, []);

  useEffect(() => {
    if (!feedback) return;
    const timeout = window.setTimeout(() => setFeedback(null), 4_000);
    return () => window.clearTimeout(timeout);
  }, [feedback]);

  return <>
    <ContextMenu state={menu?.dialog && !menu.dialog.isConnected ? null : (menu?.state ?? null)}
      container={menu?.dialog ?? undefined} onClose={() => setMenu(null)}/>
    {feedback?.dialog.isConnected ? createPortal(
      <div className="image-copy-feedback" role={feedback.tone === "error" ? "alert" : "status"}>{feedback.message}</div>,
      feedback.dialog,
    ) : null}
  </>;
}
