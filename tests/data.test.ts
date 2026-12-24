import { describe, expect, it } from 'vitest';
import { atlasSlots, BORDER, BRICK, BRICK_BYTES, brickCount, buildLevels, pageIndex, STORED, type Vec3 } from '../src/volume/layout';
import { phantomBrick } from '../src/volume/phantom';
import { EOSIN, HEMATOXYLIN, unmix } from '../src/volume/stain';

const dims: Vec3 = [256, 256, 64];
const spacing: Vec3 = [1, 1, 3];
const extent: Vec3 = [256, 256, 192];

describe('多分辨率层级', () => {
  it('先只降面内分辨率，体素接近立方体后再三轴同降', () => {
    const levels = buildLevels([512, 512, 128], spacing);
    expect(levels.map((l) => l.spacing)).toEqual([[1, 1, 3], [2, 2, 3], [4, 4, 6], [8, 8, 12], [16, 16, 24]]);
    expect(levels.at(-1)!.bricks).toEqual([1, 1, 1]);
  });

  it('每层最细体素尺寸恰好翻倍，着色器按 log2 选层依赖这一点', () => {
    for (const s of [[0.25, 0.25, 3], [1, 1, 1], [1, 2, 5]] as Vec3[]) {
      const finest = buildLevels([4096, 4096, 66], s).map((l) => Math.min(...l.spacing));
      finest.slice(1).forEach((v, i) => expect(v).toBeCloseTo(finest[i] * 2));
    }
  });

  it('页表下标不重不漏', () => {
    const levels = buildLevels([100, 70, 40], spacing);
    const seen = new Set<number>();
    for (const l of levels)
      for (let z = 0; z < l.bricks[2]; z++)
        for (let y = 0; y < l.bricks[1]; y++) for (let x = 0; x < l.bricks[0]; x++) seen.add(pageIndex(l, [x, y, z]));
    expect(seen.size).toBe(brickCount(levels));
    expect(Math.max(...seen)).toBe(seen.size - 1);
  });
});

describe('显存预算', () => {
  it('任何数据量下都不超预算，且不超过单轴纹理上限', () => {
    for (const wanted of [1, 7, 1317, 50_000, 5_000_000])
      for (const mb of [1, 16, 64, 512, 4096]) {
        const s = atlasSlots(wanted, mb * 2 ** 20, 2048);
        expect(s[0] * s[1] * s[2] * BRICK_BYTES).toBeLessThanOrEqual(mb * 2 ** 20);
        expect(Math.max(...s) * STORED).toBeLessThanOrEqual(2048);
        expect(Math.min(...s)).toBeGreaterThan(0);
      }
  });
  it('预算充足时装得下全部块', () => {
    for (const wanted of [1, 7, 100, 1317]) {
      const s = atlasSlots(wanted, 512 * 2 ** 20, 2048);
      expect(s[0] * s[1] * s[2]).toBeGreaterThanOrEqual(wanted);
    }
  });
});

describe('数据块', () => {
  const at = (b: Uint8Array, x: number, y: number, z: number) => {
    const o = 4 * (x + STORED * (y + STORED * z));
    return [...b.subarray(o, o + 4)];
  };
  it('边框与相邻块的内容一致，因此插值没有接缝', () => {
    for (const level of buildLevels(dims, spacing).slice(0, 2)) {
      const a = phantomBrick(level, [1, 1, 0], spacing, extent)!;
      const b = phantomBrick(level, [2, 1, 0], spacing, extent)!;
      for (let k = 0; k < STORED; k += 3)
        for (let j = 0; j < STORED; j++) {
          expect(at(a, BRICK + BORDER, j, k)).toEqual(at(b, BORDER, j, k));
          expect(at(b, 0, j, k)).toEqual(at(a, BRICK, j, k));
        }
    }
  });
  it('组织外的块标记为空', () => {
    const level = buildLevels(dims, spacing)[0];
    expect(phantomBrick(level, [0, 0, 0], spacing, extent)).toBeNull();
    expect(phantomBrick(level, [4, 4, 1], spacing, extent)).not.toBeNull();
  });
});

describe('染色分解', () => {
  it('能从颜色还原两种染料的浓度', () => {
    for (const [h, e] of [[1, 0], [0, 0.6], [0.8, 0.3]]) {
      const rgb = HEMATOXYLIN.map((c, i) => Math.exp(-(h * c + e * EOSIN[i]))) as Vec3;
      const [h2, e2] = unmix(rgb);
      expect(h2).toBeCloseTo(h, 5);
      expect(e2).toBeCloseTo(e, 5);
    }
  });
});

describe('显存预算', () => {
  it('不超过预算；预算不限时能装下全部内容，且几乎不浪费', () => {
    for (const wanted of [1, 500, 13735, 200000]) {
      const count = (s: number[]) => s[0] * s[1] * s[2];
      expect(count(atlasSlots(wanted, 100 * BRICK_BYTES, 2048))).toBeLessThanOrEqual(100);
      const full = count(atlasSlots(wanted, Infinity, 2048));
      expect(full).toBeGreaterThanOrEqual(wanted);
      expect(full).toBeLessThanOrEqual(wanted * 1.1 + 1);
    }
  });
});
