import type { MessageSink } from "./app-message";
import type { ContextMenuItem } from "./context-menu";
import { CopyIcon } from "./conversation-icons";
import { createElement } from "react";
import { invoke } from "./host";

let pendingCopy: AbortController | undefined;

export function displayedImage(image: HTMLImageElement) {
  const source = image.src;
  return () => {
    if (!image.isConnected || source !== image.src) throw new Error("图片预览已更换");
    return image;
  };
}

export function copyImageMenuItem(
  loadImage: (signal: AbortSignal) => HTMLImageElement | Promise<HTMLImageElement>,
  report: MessageSink,
): ContextMenuItem {
  return { label: "复制图片", icon: createElement(CopyIcon), onSelect: () => void copyImage(loadImage, report) };
}

async function copyImage(
  loadImage: (signal: AbortSignal) => HTMLImageElement | Promise<HTMLImageElement>,
  report: MessageSink,
) {
  pendingCopy?.abort();
  const request = new AbortController();
  pendingCopy = request;
  try {
    const image = await loadImage(request.signal);
    request.signal.throwIfAborted();
    if (!image.complete) await image.decode();
    request.signal.throwIfAborted();
    if (image.naturalWidth * image.naturalHeight > 40_000_000) throw new Error("图片超出复制尺寸");
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context || !canvas.width || !canvas.height) throw new Error("图片无法解码");
    context.drawImage(image, 0, 0);
    const png = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("图片无法转换为 PNG")), "image/png");
    });
    const bytes = await png.arrayBuffer();
    request.signal.throwIfAborted();
    await invoke("plugin:clipboard-manager|write_image", { bytes });
    if (!request.signal.aborted) report("图片已复制", "info");
  } catch {
    if (!request.signal.aborted) report("无法复制图片，请重试。", "error");
  } finally {
    if (pendingCopy === request) pendingCopy = undefined;
  }
}
