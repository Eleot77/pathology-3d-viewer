import { buildLevels, type BrickKey, type Vec3 } from './layout';
import type { PhantomJob, PhantomResult } from './phantom.worker';
import type { BrickData, VolumeInfo, VolumeSource } from './source';

export class PhantomSource implements VolumeSource {
  readonly info: VolumeInfo;
  readonly concurrency: number;
  private workers: Worker[];
  private pending = new Map<number, { resolve: (d: BrickData) => void; reject: (e: Error) => void }>();
  private nextId = 0;

  constructor(dims: Vec3, spacing: Vec3) {
    this.info = {
      name: '模拟组织块',
      dims,
      spacing,
      extent: dims.map((d, i) => d * spacing[i]) as Vec3,
      levels: buildLevels(dims, spacing),
      synthetic: true,
    };
    const count = Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 4) - 2));
    this.concurrency = count * 2;
    this.workers = Array.from({ length: count }, () => {
      const w = new Worker(new URL('./phantom.worker.ts', import.meta.url), { type: 'module' });
      w.onmessage = ({ data }: MessageEvent<PhantomResult>) => {
        this.pending.get(data.id)?.resolve({ voxels: data.voxels });
        this.pending.delete(data.id);
      };
      w.onerror = (e) => {
        for (const p of this.pending.values()) p.reject(new Error(`数据生成失败：${e.message}`));
        this.pending.clear();
      };
      return w;
    });
  }

  loadBrick({ level, coord }: BrickKey): Promise<BrickData> {
    const id = this.nextId++;
    const job: PhantomJob = { id, level: this.info.levels[level], coord, base: this.info.spacing, extent: this.info.extent };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.workers[id % this.workers.length].postMessage(job);
    });
  }
}
