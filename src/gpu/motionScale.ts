const STEPS = [1, 0.75, 0.5];
/** 60 Hz 下一帧 16.7 ms，给切面绘制和合成留出余量 */
const SLOW_MS = 13;
const FAST_MS = 5;
/** 换档后 GPU 耗时的平滑值要过一会儿才可信 */
const HOLD_FRAMES = 12;

/** 三维画面的动态分辨率：转动时 GPU 跟不上就降档，停下立即恢复。下次转动从上次的档位开始。 */
export class MotionScale {
  private step = 0;
  private held = 0;
  private wasMoving = false;

  update(moving: boolean, gpuMs: number | null): number {
    if (moving !== this.wasMoving) this.held = 0;
    this.wasMoving = moving;
    if (!moving) return 1;
    if (gpuMs !== null && ++this.held > HOLD_FRAMES) {
      const step = gpuMs > SLOW_MS ? this.step + 1 : gpuMs < FAST_MS ? this.step - 1 : this.step;
      const next = Math.min(STEPS.length - 1, Math.max(0, step));
      if (next !== this.step) this.held = 0;
      this.step = next;
    }
    return STEPS[this.step];
  }
}
