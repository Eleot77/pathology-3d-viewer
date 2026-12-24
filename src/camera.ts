import type { Vec3 } from './volume/layout';

export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const mul = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k];
export const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

export const TAN_HALF_FOV = Math.tan((35 * Math.PI) / 360);

/**
 * 轨道相机。显示坐标 = 以体中心为原点的 µm 坐标，Z 乘以拉伸倍数。
 *
 * 图像约定 x 向右、y 向下，按右手系 z 就指向屏幕里。因此相机的“上”取 -Z：
 * 第一张切片在最上面，从上往下看与原切片一致，不会左右镜像。
 */
export class OrbitCamera {
  yaw = 0;
  pitch = 0;
  distance = 1;
  target: Vec3 = [0, 0, 0];
  stretch = 1;

  constructor(private extent: Vec3) {
    this.reset();
  }

  private get radius(): number {
    return Math.hypot(this.extent[0], this.extent[1], this.extent[2] * this.stretch) / 2;
  }

  reset(): void {
    this.yaw = 1.05;
    this.pitch = 0.62;
    this.target = [0, 0, 0];
    this.distance = (this.radius / TAN_HALF_FOV) * 1.12;
  }

  basis(): { forward: Vec3; right: Vec3; up: Vec3; position: Vec3 } {
    const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
    const cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
    const forward: Vec3 = [-cp * cy, -cp * sy, sp];
    const right: Vec3 = [sy, -cy, 0];
    const up: Vec3 = [-sp * cy, -sp * sy, -cp];
    return { forward, right, up, position: add(this.target, mul(forward, -this.distance)) };
  }

  rotate(dx: number, dy: number): void {
    this.yaw += dx * 0.006;
    this.pitch = clamp(this.pitch + dy * 0.006, -1.55, 1.55);
  }

  pan(dx: number, dy: number, viewportHeight: number): void {
    const { right, up } = this.basis();
    const k = (2 * TAN_HALF_FOV * this.distance) / viewportHeight;
    this.target = add(this.target, add(mul(right, -dx * k), mul(up, dy * k)));
  }

  zoom(factor: number): void {
    this.distance = clamp(this.distance * factor, this.radius * 0.02, this.radius * 20);
  }

  /** 显示坐标 → µm */
  toMicrons(p: Vec3): Vec3 {
    return [p[0] + this.extent[0] / 2, p[1] + this.extent[1] / 2, p[2] / this.stretch + this.extent[2] / 2];
  }

  /** µm → 归一化屏幕坐标（左上角为 0,0）；在相机背后时返回 null */
  project(p: Vec3, aspect: number): [number, number] | null {
    const { forward, right, up, position } = this.basis();
    const q: Vec3 = [p[0] - this.extent[0] / 2, p[1] - this.extent[1] / 2, (p[2] - this.extent[2] / 2) * this.stretch];
    const v = add(q, mul(position, -1));
    const depth = dot(v, forward);
    if (depth <= 0) return null;
    return [
      0.5 + dot(v, right) / (depth * TAN_HALF_FOV * aspect) / 2,
      0.5 - dot(v, up) / (depth * TAN_HALF_FOV) / 2,
    ];
  }
}
