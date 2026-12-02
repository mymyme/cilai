export function observePreviewEnd(reader: HTMLElement | null, content: HTMLElement) {
  if (!reader) return () => {};

  let atEnd = false;
  const trackScroll = () => {
    atEnd = reader.scrollTop > 0 && reader.scrollHeight - reader.clientHeight - reader.scrollTop <= 2;
  };
  trackScroll();
  reader.addEventListener("scroll", trackScroll, { passive: true });
  let width = reader.clientWidth;
  const bounds = new ResizeObserver(() => {
    const nextWidth = reader.clientWidth;
    if (nextWidth === width) return;
    width = nextWidth;
    if (atEnd) reader.scrollTop = reader.scrollHeight;
  });
  bounds.observe(content);
  return () => {
    reader.removeEventListener("scroll", trackScroll);
    bounds.disconnect();
  };
}
