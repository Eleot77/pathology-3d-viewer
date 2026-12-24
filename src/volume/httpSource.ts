import type { DecodeJob, DecodeResult } from './decode.worker';
import { BORDER, BRICK, brickCount, buildLevels, pageIndex, type BrickKey, type Vec3 } from './layout';
import type { BrickData, VolumeInfo, VolumeSource } from './source';

interface Manifest {
  name: string; dims: Vec3; spacing: Vec3; brick: number; border: number; tile: number; grid: number;
  levelCount: number; credit: string; source: string; license: string; licenseUrl: string; changes: string;
}

/** 读取 tools/convert.py 生成的数据。index.bin 一次读入，块按需用 HTTP Range 获取，任何静态服务器都能用。 */
export class HttpSource implements VolumeSource {
  readonly info: VolumeInfo;
  readonly concurrency: number;
  private workers: Worker[];
  private pending = new Map<number, { resolve: (d: BrickData) => void; reject: (e: Error) => void }>();
  private nextId = 0;

  /** 数据不存在时返回 null。 */
  static async open(base: string, cache: RequestCache = 'default'): Promise<HttpSource | null> {
    const response = await fetch(`${base}/manifest.json`);
    // 开发服务器对不存在的路径会返回 index.html，所以还要看类型。
    if (!response.ok || !response.headers.get('content-type')?.includes('json')) return null;
    const manifest = (await response.json()) as Manifest;
    const index = new Uint32Array(await (await fetch(`${base}/index.bin`)).arrayBuffer());
    return new HttpSource(base, manifest, index, cache);
  }

  private constructor(private base: string, private manifest: Manifest, private index: Uint32Array, private cache: RequestCache) {
    const { dims, spacing } = manifest;
    const levels = buildLevels(dims, spacing);
    if (manifest.brick !== BRICK || manifest.border !== BORDER || index.length !== brickCount(levels) * 2)
      throw new Error('数据格式与 Viewer 不匹配，请重新运行转换脚本');
    this.info = {
      name: manifest.name, dims, spacing, levels, synthetic: false,
      extent: dims.map((d, i) => d * spacing[i]) as Vec3,
      credit: { text: manifest.credit, source: manifest.source, license: manifest.license, licenseUrl: manifest.licenseUrl, changes: manifest.changes },
    };
    const count = Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 4) - 2));
    this.concurrency = count * 4;
    this.workers = Array.from({ length: count }, () => {
      const w = new Worker(new URL('./decode.worker.ts', import.meta.url), { type: 'module' });
      w.onmessage = ({ data }: MessageEvent<DecodeResult>) => {
        const p = this.pending.get(data.id);
        this.pending.delete(data.id);
        if (data.voxels) p?.resolve({ voxels: data.voxels });
        else p?.reject(new Error(`读取数据块失败：${data.error}`));
      };
      return w;
    });
  }

  isEmpty({ level, coord }: BrickKey): boolean {
    return this.index[pageIndex(this.info.levels[level], coord) * 2 + 1] === 0;
  }

  loadBrick({ level, coord }: BrickKey): Promise<BrickData> {
    const page = pageIndex(this.info.levels[level], coord);
    const offset = this.index[page * 2], length = this.index[page * 2 + 1];
    if (length === 0) return Promise.resolve({ voxels: null });
    const id = this.nextId++;
    const url = new URL(`${this.base}/L${level}.pack`, location.href).href;
    const job: DecodeJob = { id, url, offset, length, tile: this.manifest.tile, grid: this.manifest.grid, cache: this.cache };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.workers[id % this.workers.length].postMessage(job);
    });
  }
}
