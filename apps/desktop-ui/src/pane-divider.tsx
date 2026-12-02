import { useEffect, useRef, useState } from "react";

export interface PaneSize {
  width: number;
  min: number;
  max: number;
  defaultWidth: number;
  onChange: (width: number, persist: boolean) => void;
  onCollapse: () => void;
  onOverflow?: () => void;
}

export function PaneDivider(props: PaneSize & { label: string; side: "left" | "right"; controls: string }) {
  const { width, min, max, defaultWidth, label, side, controls, onChange } = props;
  const current = useRef(props);
  current.current = props;
  const [drag, setDrag] = useState<{ x: number; width: number; id: number } | null>(null);
  useEffect(() => {
    if (!drag) return;
    let last = drag.width;
    let ended = false;
    const move = (event: PointerEvent) => {
      if (ended || event.pointerId !== drag.id) return;
      const size = current.current;
      const delta = event.clientX - drag.x;
      const next = Math.round(drag.width + (side === "right" ? delta : -delta));
      const collapse = next < size.min ? size.onCollapse : next > size.max ? size.onOverflow : undefined;
      if (collapse) {
        ended = true;
        size.onChange(drag.width, false);
        setDrag(null);
        collapse();
        return;
      }
      last = Math.max(size.min, Math.min(size.max, next));
      size.onChange(last, false);
    };
    const finish = (event: PointerEvent) => {
      if (ended || event.pointerId !== drag.id) return;
      ended = true;
      current.current.onChange(last, true);
      setDrag(null);
    };
    const cancel = () => {
      if (ended) return;
      ended = true;
      current.current.onChange(drag.width, false);
      setDrag(null);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", cancel);
    };
  }, [drag, side]);

  return <div role="separator" aria-orientation="vertical" aria-label={label} aria-controls={controls}
    aria-valuenow={width} aria-valuemin={min} aria-valuemax={max} tabIndex={0}
    className="pane-divider" data-side={side} data-dragging={drag ? true : undefined}
    title={label + "，双击恢复默认宽度"}
    onPointerDown={event => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture?.(event.pointerId);
      setDrag({ x: event.clientX, width, id: event.pointerId });
    }}
    onDoubleClick={() => onChange(Math.min(max, Math.max(min, defaultWidth)), true)}
    onKeyDown={event => {
      const step = side === "left" ? -16 : 16;
      const values: Record<string, number> = { ArrowRight: width + step, ArrowLeft: width - step,
        Home: side === "left" ? max : min, End: side === "left" ? min : max };
      if (!Object.hasOwn(values, event.key)) return;
      event.preventDefault();
      onChange(Math.max(min, Math.min(max, values[event.key])), true);
    }}/>;
}
