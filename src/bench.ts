import type { OrbitCamera } from './camera';
import type { Streamer } from './gpu/streamer';
import type { SlicePlane } from './plane';

interface Stage { stage: string; fps: number; p99Ms: number; maxMs: number; gpuMs: number; maxInUse: number; maxBias: number; minScale: number; settleMs: number; settledBias: number; settledInUse: number }

/**
 * 固定路线的性能测试（?bench）。动作期间不等加载完成，和真人操作一样：
 *   全景旋转一圈；推近到细胞级；停稳后贴近绕行；切面放大到细胞级并扫过整个厚度
 */
export async function runBench(deps: {
  camera: OrbitCamera; plane: SlicePlane; streamer: Streamer;
  invalidate: () => void; gpuMs: () => number | null; scale: () => number; inUse: () => number; idle: () => boolean;
}): Promise<{ firstViewMs: number; viewCompleteMs: number; stages: Stage[] }> {
  const { camera, plane, streamer, invalidate } = deps;
  const next = () => new Promise<number>(requestAnimationFrame);
  const waitIdle = async () => {
    const start = performance.now();
    do await next(); while (!deps.idle() && performance.now() - start < 60_000);
    return performance.now() - start;
  };
  await waitIdle();

  const stages: Stage[] = [];
  const stage = async (name: string, seconds: number, step: (t: number) => void) => {
    const gaps: number[] = [], gpu: number[] = [];
    let maxInUse = 0, maxBias = 0, minScale = 1;
    const start = await next();
    let last = start;
    while (last - start < seconds * 1000) {
      step((last - start) / (seconds * 1000));
      invalidate();
      const now = await next();
      gaps.push(now - last);
      gpu.push(deps.gpuMs() ?? NaN);
      maxInUse = Math.max(maxInUse, deps.inUse());
      maxBias = Math.max(maxBias, streamer.bias);
      minScale = Math.min(minScale, deps.scale());
      last = now;
    }
    const settleMs = Math.round(await waitIdle());
    gaps.sort((a, b) => a - b);
    const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
    stages.push({
      stage: name, fps: +(1000 / mean(gaps)).toFixed(1), p99Ms: +gaps[Math.floor(gaps.length * 0.99)].toFixed(1), maxMs: Math.round(gaps[gaps.length - 1]),
      gpuMs: +mean(gpu).toFixed(1), maxInUse, maxBias, minScale,
      settleMs, settledBias: streamer.bias, settledInUse: deps.inUse(),
    });
  };

  camera.reset();
  const { yaw, distance } = camera;
  await stage('全景旋转', 6, (t) => (camera.yaw = yaw + t * 2 * Math.PI));
  await stage('推近到细胞级', 6, (t) => {
    camera.distance = distance * 0.04 ** Math.min(1, t * 1.6);
    camera.yaw = yaw + t * 1.5;
  });
  const near = camera.yaw;
  await stage('贴近绕行', 6, (t) => (camera.yaw = near + t * 0.5));
  camera.reset();
  const perPixel = plane.perPixel;
  await stage('切面扫描', 6, (t) => {
    plane.perPixel = perPixel * (0.8 / perPixel) ** Math.min(1, t * 3);
    plane.depth = 0.5 + 0.45 * Math.sin(t * 2 * Math.PI);
  });
  const mark = (name: string) => Math.round(performance.getEntriesByName(name)[0]?.startTime ?? NaN);
  return { firstViewMs: mark('first-view'), viewCompleteMs: mark('view-complete'), stages };
}
