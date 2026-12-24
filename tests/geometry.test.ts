import { describe, expect, it } from 'vitest';
import { dot, OrbitCamera } from '../src/camera';
import { SlicePlane } from '../src/plane';
import type { Vec3 } from '../src/volume/layout';

const extent: Vec3 = [512, 512, 384];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const close = (a: number[], b: number[]) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], 6));

describe('切面', () => {
  it('倾角为 0 时就是原切片：右为 +X，下为 +Y', () => {
    const { u, v, n } = new SlicePlane(extent).axes();
    close(u, [1, 0, 0]);
    close(v, [0, 1, 0]);
    close(n, [0, 0, 1]);
  });
  it('任意角度下都是右手正交基，不产生镜像', () => {
    const p = new SlicePlane(extent);
    for (let i = 0; i < 50; i++) {
      p.tilt = i * 0.063;
      p.azimuth = i * 0.41;
      const { u, v, n } = p.axes();
      close(cross(u, v), n);
      expect(dot(u, u)).toBeCloseTo(1, 6);
      expect(dot(u, v)).toBeCloseTo(0, 6);
    }
  });
  it('点选与定位互逆', () => {
    const p = new SlicePlane(extent);
    p.tilt = 0.7;
    p.azimuth = 2.1;
    p.recenter();
    p.perPixel = 0.4;
    const at = p.locate(p.pick(37, -81));
    close([at.x, at.y, at.away], [37, -81, 0]);
  });
  it('缩放时指针下的点不动', () => {
    const p = new SlicePlane(extent);
    const before = p.pick(120, 60);
    p.zoomAt(0.5, 120, 60);
    close(p.pick(120, 60), before);
  });
});

describe('相机', () => {
  it('视线中心投影到屏幕正中', () => {
    const c = new OrbitCamera(extent);
    c.stretch = 3;
    close(c.project([256, 256, 192], 1.6)!, [0.5, 0.5]);
  });
  it('从上方看不镜像：X 向右时 Y 向下，第一张切片在上', () => {
    const c = new OrbitCamera(extent);
    c.yaw = Math.PI / 2;
    c.pitch = 1.2;
    const mid = c.project([256, 256, 0], 1)!;
    expect(c.project([356, 256, 0], 1)![0]).toBeGreaterThan(mid[0]);
    expect(c.project([256, 356, 0], 1)![1]).toBeGreaterThan(mid[1]);
    c.pitch = 0.1;
    expect(c.project([256, 256, 0], 1)![1]).toBeLessThan(c.project([256, 256, 384], 1)![1]);
  });
});
