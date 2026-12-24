export type Vec3 = [number, number, number];

/** 每块的有效体素边长。 */
export const BRICK = 32;
/** 每侧多存一圈邻居体素，这样硬件三线性插值在块边界处不会出现接缝。 */
export const BORDER = 1;
export const STORED = BRICK + 2 * BORDER;
export const BYTES_PER_VOXEL = 4;
export const BRICK_BYTES = STORED ** 3 * BYTES_PER_VOXEL;

export interface Level {
  index: number;
  /** 该层体素数 */
  dims: Vec3;
  /** 该层体素尺寸，µm */
  spacing: Vec3;
  /** 该层块数 */
  bricks: Vec3;
  /** 该层在页表中的起始下标 */
  pageOffset: number;
}

export interface BrickKey {
  level: number;
  coord: Vec3;
}

/**
 * 构建多分辨率层级，level 0 最细，直到整个体只剩一块。
 *
 * 病理切片的面内分辨率远高于片厚（如 1 µm 对 3 µm）。三个轴一起减半会过早丢掉
 * 本来就稀少的 Z 信息，所以只减半明显更细的轴，让体素逐渐接近立方体。
 */
export function buildLevels(dims: Vec3, spacing: Vec3): Level[] {
  const levels: Level[] = [];
  let d: Vec3 = [...dims];
  let s: Vec3 = [...spacing];
  let pageOffset = 0;
  for (;;) {
    const bricks = d.map((n) => Math.ceil(n / BRICK)) as Vec3;
    levels.push({ index: levels.length, dims: d, spacing: s, bricks, pageOffset });
    const count = bricks[0] * bricks[1] * bricks[2];
    pageOffset += count;
    if (count === 1) return levels;
    const finest = Math.min(...s);
    const halve = s.map((v) => v < 2 * finest);
    d = d.map((n, i) => (halve[i] ? Math.ceil(n / 2) : n)) as Vec3;
    s = s.map((v, i) => (halve[i] ? v * 2 : v)) as Vec3;
  }
}

export function brickCount(levels: Level[]): number {
  const last = levels[levels.length - 1];
  return last.pageOffset + last.bricks[0] * last.bricks[1] * last.bricks[2];
}

export function pageIndex(level: Level, [x, y, z]: Vec3): number {
  return level.pageOffset + x + level.bricks[0] * (y + level.bricks[1] * z);
}

/** 块内第 i 个存储体素对应的整体体素下标；越界时取边缘体素。 */
export function storedToVoxel(brick: number, i: number, dim: number): number {
  return Math.min(dim - 1, Math.max(0, brick * BRICK + i - BORDER));
}

/** 在预算内为块池选择三维排布，返回每轴槽位数。 */
export function atlasSlots(wanted: number, budgetBytes: number, maxDim: number): Vec3 {
  const perAxis = Math.floor(maxDim / STORED);
  const affordable = Math.floor(budgetBytes / BRICK_BYTES);
  const target = Math.min(wanted, affordable, perAxis ** 3);
  if (target < 1) throw new Error('显存预算放不下一个数据块');
  const side = Math.min(perAxis, Math.max(1, Math.floor(Math.cbrt(target))));
  const ny = Math.min(perAxis, Math.max(1, Math.floor(Math.sqrt(target / side))));
  const layer = side * ny;
  const nz = Math.min(perAxis, Math.ceil(target / layer), Math.floor(affordable / layer));
  return [side, ny, nz];
}

/** 页表下标 → 层和块坐标，pageIndex 的逆运算。 */
export function pageKey(levels: Level[], page: number): BrickKey {
  let level = levels.length - 1;
  while (levels[level].pageOffset > page) level--;
  const { bricks, pageOffset } = levels[level];
  const i = page - pageOffset;
  return { level, coord: [i % bricks[0], Math.floor(i / bricks[0]) % bricks[1], Math.floor(i / (bricks[0] * bricks[1]))] };
}
