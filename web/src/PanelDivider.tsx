import { useLayoutEffect, useRef, useState } from 'react';

const limits = {
  'project-navigator': { min: 180, max: 360, portion: 0.23, direction: 1, variable: '--directory-width' },
  'agent-panel': { min: 280, max: 510, portion: 0.35, direction: -1, variable: '--tools-width' },
};
export type PanelId = keyof typeof limits;

// Keep the drag local to the grid, so it never re-renders the manuscript.
export function PanelDivider({ panel, label }: { panel: PanelId; label: string }) {
  const element = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; width: number } | null>(null);
  const { min, max, portion, direction, variable } = limits[panel];
  const key = 'novelcreater:' + panel + ':width';
  const [width, report] = useState(min);
  const maximum = () => Math.min(max, Math.floor(window.innerWidth * portion));
  function resize(value: number | null, save: boolean) {
    const grid = element.current?.parentElement?.parentElement;
    if (!grid) return;
    const size = value === null ? null : Math.min(maximum(), Math.max(min, Math.round(value)));
    if (size === null) grid.style.removeProperty(variable);
    else grid.style.setProperty(variable, size + 'px');
    if (save) {
      try {
        if (size === null) localStorage.removeItem(key);
        else localStorage.setItem(key, String(size));
      } catch { /* Resizing works without storage. */ }
    }
  }
  useLayoutEffect(() => {
    const pane = element.current!.parentElement!;
    const grid = pane.parentElement!;
    try {
      const saved = Number(localStorage.getItem(key));
      if (saved >= min && saved <= max) grid.style.setProperty(variable, saved + 'px');
    } catch { /* Use the design width. */ }
    const observer = new ResizeObserver(() => {
      if (pane.offsetWidth) report(pane.offsetWidth);
    });
    observer.observe(pane);
    return () => { observer.disconnect(); grid.style.removeProperty(variable); };
  }, [key, variable, min, max]);
  return <div ref={element} className="panel-divider" role="separator" tabIndex={0}
    aria-controls={panel} aria-label={label + '宽度'} aria-orientation="vertical"
    aria-valuemin={min} aria-valuemax={maximum()} aria-valuenow={width} title="拖动调整宽度，双击复位"
    onDoubleClick={() => resize(null, true)}
    onPointerDown={event => {
      if (event.button !== 0 || !event.isPrimary) return;
      event.preventDefault();
      drag.current = { x: event.clientX, width: event.currentTarget.parentElement!.offsetWidth };
      event.currentTarget.setPointerCapture(event.pointerId);
    }}
    onPointerMove={event => {
      const start = drag.current;
      if (start) resize(start.width + direction * (event.clientX - start.x), false);
    }}
    onPointerUp={event => {
      const start = drag.current;
      if (start && start.x !== event.clientX) resize(start.width + direction * (event.clientX - start.x), true);
      drag.current = null;
    }}
    onLostPointerCapture={() => { drag.current = null; }}
    onKeyDown={event => {
      if (event.key === 'Enter') resize(null, true);
      else if (event.key === 'Home') resize(min, true);
      else if (event.key === 'End') resize(maximum(), true);
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        resize(width + direction * (event.key === 'ArrowRight' ? 12 : -12), true);
      } else return;
      event.preventDefault();
    }}/>;
}
