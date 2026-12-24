import { add, dot, mul } from './camera';
import type { Vec3 } from './volume/layout';

/** 任意切面，在真实物理坐标中定义。u、v 为面内的右和下，u × v = n。 */
export class SlicePlane {
  tilt = 0;
  azimuth = 0;
  /** 沿法向的位置，0 到 1 */
  depth = 0.5;
  /** 切面视图中心（面内坐标，µm）与缩放 */
  center: [number, number] = [0, 0];
  perPixel = 1;

  constructor(private extent: Vec3) {
    this.recenter();
  }

  /** R = Rz(方位)·Ry(倾角)·Rz(-方位)：倾角为 0 时转方位不会让画面打转。 */
  axes(): { u: Vec3; v: Vec3; n: Vec3 } {
    const ct = Math.cos(this.tilt), st = Math.sin(this.tilt);
    const ca = Math.cos(this.azimuth), sa = Math.sin(this.azimuth);
    const k = 1 - ct;
    return {
      u: [1 - k * ca * ca, -k * ca * sa, -st * ca],
      v: [-k * ca * sa, 1 - k * sa * sa, -st * sa],
      n: [st * ca, st * sa, ct],
    };
  }

  /** 体在法向上的投影范围 */
  private range(): [number, number] {
    const { n } = this.axes();
    let lo = 0, hi = 0;
    n.forEach((c, i) => (c < 0 ? (lo += c * this.extent[i]) : (hi += c * this.extent[i])));
    return [lo, hi];
  }

  get travel(): number {
    const [lo, hi] = this.range();
    return hi - lo;
  }

  get offset(): number {
    const [lo, hi] = this.range();
    return lo + (hi - lo) * this.depth;
  }

  point(a: number, b: number): Vec3 {
    const { u, v, n } = this.axes();
    return add(mul(n, this.offset), add(mul(u, a), mul(v, b)));
  }

  recenter(): void {
    const { u, v } = this.axes();
    const c = mul(this.extent, 0.5);
    this.center = [dot(u, c), dot(v, c)];
  }

  fit(width: number, height: number): void {
    const { u, v } = this.axes();
    const span = (a: Vec3) => a.reduce((sum, c, i) => sum + Math.abs(c) * this.extent[i], 0);
    this.perPixel = Math.max(span(u) / width, span(v) / height) * 1.04;
    this.recenter();
  }

  /** 视图内像素偏移（相对中心）→ µm */
  pick(dx: number, dy: number): Vec3 {
    return this.point(this.center[0] + dx * this.perPixel, this.center[1] + dy * this.perPixel);
  }

  /** µm → 视图内像素偏移，以及离切面的距离 */
  locate(p: Vec3): { x: number; y: number; away: number } {
    const { u, v, n } = this.axes();
    return {
      x: (dot(p, u) - this.center[0]) / this.perPixel,
      y: (dot(p, v) - this.center[1]) / this.perPixel,
      away: Math.abs(dot(p, n) - this.offset),
    };
  }

  zoomAt(factor: number, dx: number, dy: number): void {
    const next = Math.min(8, Math.max(0.05, this.perPixel * factor));
    this.center[0] += dx * (this.perPixel - next);
    this.center[1] += dy * (this.perPixel - next);
    this.perPixel = next;
  }
}
