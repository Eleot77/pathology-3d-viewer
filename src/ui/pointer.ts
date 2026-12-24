export interface PointerHandlers {
  drag(dx: number, dy: number, secondary: boolean): void;
  /** factor < 1 为放大；x、y 是相对画布中心的 CSS 像素 */
  zoom(factor: number, x: number, y: number): void;
  hover?(x: number, y: number): void;
  tap?(x: number, y: number): void;
}

/** 统一处理鼠标、触控板和触摸。双指：捏合缩放并平移。 */
export function attachPointer(canvas: HTMLCanvasElement, handlers: PointerHandlers): void {
  const active = new Map<number, { x: number; y: number }>();
  let moved = 0;
  let multi = false;
  const centered = (x: number, y: number): [number, number] => {
    const r = canvas.getBoundingClientRect();
    return [x - r.left - r.width / 2, y - r.top - r.height / 2];
  };
  const pair = () => {
    const [a, b] = [...active.values()];
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, spread: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
  };

  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture(e.pointerId);
    active.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (active.size === 1) {
      moved = 0;
      multi = false;
    } else multi = true;
  });
  canvas.addEventListener('pointermove', (e) => {
    const last = active.get(e.pointerId);
    if (!last) {
      handlers.hover?.(...centered(e.clientX, e.clientY));
      return;
    }
    const now = { x: e.clientX, y: e.clientY };
    if (active.size === 2) {
      const before = pair();
      active.set(e.pointerId, now);
      const after = pair();
      handlers.zoom(before.spread / after.spread, ...centered(after.x, after.y));
      handlers.drag(after.x - before.x, after.y - before.y, true);
      return;
    }
    active.set(e.pointerId, now);
    if (active.size > 2) return;
    moved += Math.abs(now.x - last.x) + Math.abs(now.y - last.y);
    // 按住后的轻微抖动不算拖动，否则点击标记会带着画面跑。
    if (moved > 3) handlers.drag(now.x - last.x, now.y - last.y, e.shiftKey || (e.buttons & 6) !== 0);
  });
  const release = (e: PointerEvent) => {
    if (!active.delete(e.pointerId)) return;
    if (e.type === 'pointerup' && e.button === 0 && !multi && moved <= 3) handlers.tap?.(...centered(e.clientX, e.clientY));
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);
  // 松开事件可能丢失（如切换窗口），捕获结束时一并清理，避免画面粘在指针上。
  canvas.addEventListener('lostpointercapture', release);
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const pixels = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * 16 : e.deltaY;
      // 触控板捏合在浏览器里表现为带 ctrlKey 的滚轮，数值小得多。
      const speed = e.ctrlKey ? 0.01 : 0.0015;
      handlers.zoom(Math.exp(Math.max(-200, Math.min(200, pixels)) * speed), ...centered(e.clientX, e.clientY));
    },
    { passive: false },
  );
}
