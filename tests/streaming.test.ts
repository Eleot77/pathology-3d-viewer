import { describe, expect, it } from 'vitest';
import { BrickCache } from '../src/gpu/brickCache';
import { Streamer, type BrickStore } from '../src/gpu/streamer';
import { BRICK_BYTES, brickCount, BORDER, buildLevels, pageIndex, pageKey, STORED, storedToVoxel, type BrickKey, type Vec3 } from '../src/volume/layout';
import { RegionSource } from '../src/volume/regionSource';
import type { VolumeSource } from '../src/volume/source';

const flush = () => new Promise((r) => setTimeout(r));

describe('块缓存', () => {
  it('淘汰最久没用的块，常驻块和正在用的块不动', () => {
    const c = new BrickCache(3, 10);
    c.allocate(0, 1, true);
    c.allocate(1, 1, false);
    c.allocate(2, 2, false);
    expect(c.allocate(3, 5, false)).toBeNull();
    c.touch(1, 30);
    expect(c.allocate(3, 31, false)!.evicted).toBe(2);
    expect([0, 1, 2, 3].map((p) => c.has(p))).toEqual([true, true, false, true]);
    expect(c.allocate(4, 32, false)).toBeNull();
  });
});

/** 每个体素的颜色由它的整体坐标决定，便于核对映射是否正确 */
function coordinateSource(dims: Vec3): VolumeSource & { loads: number } {
  const spacing: Vec3 = [1, 1, 3];
  const levels = buildLevels(dims, spacing);
  return {
    loads: 0,
    concurrency: 8,
    info: { name: '', dims, spacing, levels, synthetic: true, extent: dims.map((d, i) => d * spacing[i]) as Vec3 },
    async loadBrick({ level, coord }: BrickKey) {
      this.loads++;
      const out = new Uint8Array(BRICK_BYTES);
      const at = (i: number, a: number) => storedToVoxel(coord[a], i, levels[level].dims[a]);
      for (let k = 0, o = 0; k < STORED; k++)
        for (let j = 0; j < STORED; j++) for (let i = 0; i < STORED; i++, o += 4) out.set([at(i, 0) & 255, at(j, 1) & 255, at(k, 2) & 255, 9], o);
      return { voxels: out };
    },
  };
}

function setup(capacity: number, dims: Vec3 = [512, 512, 64]) {
  const source = coordinateSource(dims);
  const pages = brickCount(source.info.levels);
  const cache = new BrickCache(capacity, pages);
  const store: BrickStore = {
    pages, cache,
    isMissing: (p) => !cache.has(p),
    insert: (p, _v, frame, pinned) => cache.allocate(p, frame, pinned) !== null,
  };
  const streamer = new Streamer(source, store);
  let frame = 0;
  const run = async (wanted: number[], frames: number, ahead: number[] = []) => {
    const half = Math.ceil(pages / 32);
    for (let n = 0; n < frames; n++) {
      frame++;
      const words = new Uint32Array(half * 2);
      for (const p of wanted) words[p >> 5] |= 1 << (p & 31);
      for (const p of ahead) words[half + (p >> 5)] |= 1 << (p & 31);
      streamer.feedback(words, frame);
      streamer.tick(frame);
      await flush();
    }
  };
  return { source, pages, cache, streamer, run, levels: source.info.levels };
}

describe('按视角加载', () => {
  it('页号与块坐标互逆', () => {
    const levels = buildLevels([300, 200, 66], [1, 1, 3]);
    for (let p = 0; p < brickCount(levels); p++) {
      const k = pageKey(levels, p);
      expect(pageIndex(levels[k.level], k.coord)).toBe(p);
    }
  });
  it('只加载被报告的块和常驻块，装好后停止工作', async () => {
    const t = setup(200);
    await t.run([3, 4, 5], 60);
    expect([3, 4, 5].every((p) => t.cache.has(p))).toBe(true);
    expect(t.cache.has(6)).toBe(false);
    expect(t.streamer.busy).toBe(false);
    const loads = t.source.loads;
    await t.run([3, 4, 5], 30);
    expect(t.source.loads).toBe(loads);
  });
  it('视角移走后，新块能换掉旧块', async () => {
    const t = setup(100);
    const range = (a: number, n: number) => Array.from({ length: n }, (_, i) => a + i);
    await t.run(range(0, 60), 60);
    await t.run(range(200, 60), 80);
    expect(range(200, 60).every((p) => t.cache.has(p))).toBe(true);
    expect(t.cache.resident).toBeLessThanOrEqual(100);
  });
  it('需求超过预算时降低精度，不会反复换进换出', async () => {
    const t = setup(80);
    await t.run(Array.from({ length: 300 }, (_, i) => i), 100);
    expect(t.streamer.bias).toBeGreaterThan(0);
    const loads = t.source.loads;
    await t.run(Array.from({ length: 300 }, (_, i) => i), 40);
    expect(t.source.loads - loads).toBeLessThan(5);
  });
});

describe('预取', () => {
  const range = (a: number, n: number) => Array.from({ length: n }, (_, i) => a + i);
  it('放得下时预取', async () => {
    const t = setup(200);
    await t.run(range(0, 30), 60, range(100, 40));
    expect(range(100, 40).every((p) => t.cache.has(p))).toBe(true);
  });
  it('放不下时不反复换进换出，能停下来', async () => {
    const t = setup(80);
    await t.run(range(0, 30), 60, range(100, 150));
    const loads = t.source.loads;
    await t.run(range(0, 30), 60, range(100, 150));
    expect(t.source.loads).toBe(loads);
    expect(t.streamer.busy).toBe(false);
  });
});

describe('精度恢复', () => {
  it('需求回落后，停止绘制之前精度已完全恢复', async () => {
    const t = setup(80);
    await t.run(Array.from({ length: 300 }, (_, i) => i), 100);
    expect(t.streamer.bias).toBeGreaterThan(0);
    t.streamer.viewChanged();
    let frames = 0;
    do await t.run([3], 1); while (t.streamer.busy && ++frames < 1000);
    expect(t.streamer.bias).toBe(0);
  });
});

describe('精度振荡', () => {
  it('更细一级就超预算时，停在装得下的精度，不来回切换', async () => {
    const t = setup(80);
    const range = (n: number) => Array.from({ length: n }, (_, i) => i);
    t.streamer.viewChanged();
    let frames = 0, changes = 0, last = 0;
    do {
      await t.run(range(t.streamer.bias < 0.5 ? 200 : 5), 1);
      if (t.streamer.bias !== last) changes++;
      last = t.streamer.bias;
    } while ((t.streamer.busy || frames < 60) && ++frames < 1000);
    expect(frames).toBeLessThan(400);
    expect(changes).toBeLessThan(5);
    expect(t.streamer.bias).toBeGreaterThanOrEqual(0.5);
  });
});

describe('压力测试数据', () => {
  it('拼接后每个体素都来自原数据的正确位置', async () => {
    const base = coordinateSource([250, 240, 66]);
    const tile: Vec3 = [256, 256, 64];
    const region = new RegionSource(base, '', [512, 512, 128], [0, 0, 0], tile);
    for (const key of [{ level: 0, coord: [9, 1, 2] }, { level: 1, coord: [5, 5, 3] }, { level: 3, coord: [1, 1, 0] }] as BrickKey[]) {
      const { voxels } = await region.loadBrick(key);
      const level = region.info.levels[key.level];
      for (const [i, j, k] of [[1, 1, 1], [8, 20, 5], [20, 9, 14]]) {
        const got = voxels!.subarray(4 * (i + STORED * (j + STORED * k)));
        const want = [i, j, k].map((v, a) => {
          const voxel = key.coord[a] * 32 + v - BORDER;
          return voxel % (tile[a] / (level.spacing[a] / region.info.spacing[a]));
        });
        const inside = want.every((v, a) => v < base.info.levels[key.level].dims[a]);
        expect([...got.subarray(0, 3)]).toEqual(inside ? want : [255, 255, 255]);
      }
    }
  });
});
