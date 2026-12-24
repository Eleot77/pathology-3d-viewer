import { BRICK, BRICK_BYTES, BORDER, buildLevels, STORED, storedToVoxel, type BrickKey, type Level, type Vec3 } from './layout';
import type { BrickData, VolumeInfo, VolumeSource } from './source';

/** 拼块在主线程上做，连续工作这么久就让出一次，避免卡住画面 */
const SLICE_MS = 8;

/**
 * 把已有数据裁剪或重复拼接成任意大小的体，用于压力测试。不占额外磁盘。
 *
 * 前几层的块边界与原数据对齐，直接转发；更粗的层对不齐，由原数据的块逐体素拼出来。
 * 接缝处的边框体素取自原数据而不是相邻的副本，但那里都是空白，看不出差别。
 */
export class RegionSource implements VolumeSource {
  readonly info: VolumeInfo;
  readonly concurrency: number;
  private turn: Promise<unknown> = Promise.resolve();
  private sliceStart = 0;
  private composed = new Map<string, Promise<BrickData>>();

  /** origin、tile 的单位是最细层体素；tile 为重复周期 */
  constructor(private base: VolumeSource, name: string, dims: Vec3, private origin: Vec3, private tile: Vec3) {
    const { spacing, credit } = base.info;
    this.info = {
      name, dims, spacing, credit, synthetic: false,
      extent: dims.map((d, i) => d * spacing[i]) as Vec3,
      levels: buildLevels(dims, spacing),
    };
    this.concurrency = base.concurrency;
  }

  /** 与原数据的块一一对应时返回那一块；落在原数据之外返回 null；对不齐返回 undefined。 */
  private aligned({ level, coord }: BrickKey): BrickKey | null | undefined {
    const source = this.base.info.levels[level];
    if (!source) return undefined;
    const scale = source.spacing.map((s, i) => s / this.info.spacing[i]);
    const step = scale.map((s) => s * BRICK);
    if (step.some((s, i) => this.tile[i] % s !== 0 || this.origin[i] % s !== 0)) return undefined;
    const c = coord.map((v, i) => (v + this.origin[i] / step[i]) % (this.tile[i] / step[i])) as Vec3;
    return c.some((v, i) => v >= source.bricks[i]) ? null : { level, coord: c };
  }

  /** 每个存储体素对应原数据哪个体素；-1 表示在原数据之外 */
  private lookup(level: Level, source: Level, coord: Vec3, axis: number): Int32Array {
    const base = this.info.spacing[axis];
    const period = this.tile[axis] * base;
    return Int32Array.from({ length: STORED }, (_, i) => {
      const v = storedToVoxel(coord[axis], i, level.dims[axis]);
      const at = ((v + 0.5) * level.spacing[axis] + this.origin[axis] * base) % period;
      const s = Math.floor(at / source.spacing[axis]);
      return s < source.dims[axis] ? s : -1;
    });
  }

  private pieces({ level, coord }: BrickKey) {
    const source = this.base.info.levels[Math.min(level, this.base.info.levels.length - 1)];
    const axes = [0, 1, 2].map((a) => this.lookup(this.info.levels[level], source, coord, a));
    const used = axes.map((a) => [...new Set([...a].filter((v) => v >= 0).map((v) => Math.floor(v / BRICK)))]);
    const keys: BrickKey[] = [];
    for (const z of used[2]) for (const y of used[1]) for (const x of used[0]) keys.push({ level: source.index, coord: [x, y, z] });
    return { source, axes, keys: keys.filter((k) => !this.base.isEmpty?.(k)) };
  }

  isEmpty(key: BrickKey): boolean {
    const direct = this.aligned(key);
    if (direct === null) return true;
    if (direct) return this.base.isEmpty?.(direct) ?? false;
    return this.pieces(key).keys.length === 0;
  }

  async loadBrick(key: BrickKey): Promise<BrickData> {
    const direct = this.aligned(key);
    if (direct === null) return { voxels: null };
    if (direct) return this.base.loadBrick(direct);

    const { axes, keys } = this.pieces(key);
    const id = (k: BrickKey) => `${k.level}/${k.coord.join()}`;
    const bricks = new Map<string, Uint8Array | null>();
    await Promise.all(keys.map(async (k) => {
      let p = this.composed.get(id(k));
      if (!p) {
        p = this.base.loadBrick(k);
        this.composed.set(id(k), p);
      }
      bricks.set(k.coord.join(), (await p).voxels);
    }));
    const result = this.turn.then(async () => {
      if (performance.now() - this.sliceStart > SLICE_MS) {
        await new Promise((r) => setTimeout(r));
        this.sliceStart = performance.now();
      }
      return this.compose(axes, bricks);
    });
    this.turn = result;
    return result;
  }

  private compose(axes: Int32Array[], bricks: Map<string, Uint8Array | null>): BrickData {
    const out = new Uint8Array(BRICK_BYTES);
    const view = new Uint32Array(out.buffer);
    view.fill(0x00ffffff); // 白色、密度 0（小端）
    let empty = true;
    for (let k = 0, o = 0; k < STORED; k++)
      for (let j = 0; j < STORED; j++) {
        const vy = axes[1][j], vz = axes[2][k];
        let current = -1, words: Uint32Array | null = null;
        for (let i = 0; i < STORED; i++, o++) {
          const vx = axes[0][i];
          if (vx < 0 || vy < 0 || vz < 0) continue;
          const c = Math.floor(vx / BRICK);
          if (c !== current) {
            current = c;
            const b = bricks.get(`${c},${Math.floor(vy / BRICK)},${Math.floor(vz / BRICK)}`);
            words = b ? new Uint32Array(b.buffer, b.byteOffset, b.byteLength / 4) : null;
          }
          if (!words) continue;
          view[o] = words[(vx % BRICK) + BORDER + STORED * ((vy % BRICK) + BORDER + STORED * ((vz % BRICK) + BORDER))];
          empty = false;
        }
      }
    return { voxels: empty ? null : out };
  }
}
