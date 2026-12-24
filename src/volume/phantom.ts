import { BRICK_BYTES, STORED, storedToVoxel, type Level, type Vec3 } from './layout';
import { density, EOSIN, HEMATOXYLIN } from './stain';

/**
 * 模拟 H&E 组织块。颜色只由坐标决定，任意一块都能独立生成，不必先造出整个体。
 * 结构：导管（空腔 + 上皮细胞环）、肿瘤团（密集大核）、间质（稀疏小核 + 纤维）。
 * 仅用于验证渲染，不具备病理意义。
 */
function hash(x: number, y: number, z: number, seed: number): number {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 1440662683) ^ Math.imul(seed, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1103515245);
  h = Math.imul(h ^ (h >>> 16), 2246822519);
  return ((h ^ (h >>> 13)) >>> 0) / 4294967296;
}

function noise(x: number, y: number, z: number, seed: number): number {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  let fx = x - ix, fy = y - iy, fz = z - iz;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  fz = fz * fz * (3 - 2 * fz);
  // 热点函数：每体素调用数次，因此直接展开八个角点。
  const c000 = hash(ix, iy, iz, seed), c100 = hash(ix + 1, iy, iz, seed);
  const c010 = hash(ix, iy + 1, iz, seed), c110 = hash(ix + 1, iy + 1, iz, seed);
  const c001 = hash(ix, iy, iz + 1, seed), c101 = hash(ix + 1, iy, iz + 1, seed);
  const c011 = hash(ix, iy + 1, iz + 1, seed), c111 = hash(ix + 1, iy + 1, iz + 1, seed);
  const x00 = c000 + (c100 - c000) * fx;
  const x10 = c010 + (c110 - c010) * fx;
  const x01 = c001 + (c101 - c001) * fx;
  const x11 = c011 + (c111 - c011) * fx;
  const y0 = x00 + (x10 - x00) * fy;
  return y0 + (x01 + (x11 - x01) * fy - y0) * fz;
}

function smoothstep(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

const TILE = 256;
const CELL = 11;

/** 把 (H, E) 浓度写入 out。坐标单位 µm。 */
export function stainAt(x: number, y: number, z: number, ext: Vec3, out: Float64Array): void {
  out[0] = out[1] = 0;

  const ex = (x / ext[0] - 0.5) / 0.47;
  const ey = (y / ext[1] - 0.5) / 0.44;
  const r = Math.hypot(ex, ey);
  if (r > 1.02) return;
  const large = noise(x / 90, y / 90, z / 120, 1);
  const tissue = smoothstep(1, 0.985, r + 0.16 * large);
  if (tissue <= 0) return;

  // 导管：每个 256 µm 方格一根，沿 Z 弯曲。
  const tx = Math.floor(x / TILE), ty = Math.floor(y / TILE);
  const phase = hash(tx, ty, 0, 2) * 6.283;
  const cx = (tx + 0.5) * TILE + (hash(tx, ty, 0, 3) - 0.5) * 50 + 28 * Math.sin(z / 75 + phase);
  const cy = (ty + 0.5) * TILE + (hash(tx, ty, 0, 4) - 0.5) * 50 + 28 * Math.cos(z / 95 + phase);
  const lumen = 26 + 9 * Math.sin(z / 40 + phase) + 12 * (large - 0.5);
  const wall = Math.hypot(x - cx, y - cy) - lumen;
  const inTissue = smoothstep(-1.5, 0.5, wall);
  if (inTissue <= 0) return;
  const epithelium = 1 - smoothstep(16, 19, wall);

  const tr = Math.hypot((x / ext[0] - 0.5) / 0.19, (y / ext[1] - 0.5) / 0.17, (z / ext[2] - 0.5) / 0.4);
  const tumor = tr > 1.25 ? 0 : (1 - epithelium) * smoothstep(1, 0.95, tr + 0.5 * (noise(x / 35, y / 35, z / 35, 5) - 0.5));

  // 间质纤维：在一个方向上拉长的噪声；深浅相间，间隙接近空白。
  const fiber = noise((x + 0.6 * y) / 5, (y - 0.6 * x) / 38, z / 14, 6);
  const gap = smoothstep(0.18, 0.4, fiber);
  const cellular = Math.max(epithelium, tumor);
  let e = (1 - cellular) * gap * (0.25 + 0.5 * fiber) + cellular * 0.42;
  let h = cellular * 0.12;

  // 细胞核：每个网格最多一个，偏移受限，只需查最近的 2×2×2 个网格。
  const presence = 0.13 + epithelium * 0.8 + tumor * 0.75;
  // 先用平滑噪声扭曲坐标，否则细胞核会排成整齐的网格。
  const wx = x + 16 * noise(x / 24, y / 24, z / 24, 13);
  const wy = y + 16 * noise(x / 24, y / 24, z / 24, 14);
  const wz = z + 16 * noise(x / 24, y / 24, z / 24, 15);
  const gx = Math.floor(wx / CELL - 0.5), gy = Math.floor(wy / CELL - 0.5), gz = Math.floor(wz / CELL - 0.5);
  for (let i = 0; i < 8; i++) {
    const nx = gx + (i & 1), ny = gy + ((i >> 1) & 1), nz = gz + (i >> 2);
    const pick = hash(nx, ny, nz, 7);
    if (pick > presence) continue;
    const dx = wx - (nx + 0.5 + 0.7 * (hash(nx, ny, nz, 8) - 0.5)) * CELL;
    const dy = wy - (ny + 0.5 + 0.7 * (hash(nx, ny, nz, 9) - 0.5)) * CELL;
    const dz = wz - (nz + 0.5 + 0.7 * (hash(nx, ny, nz, 10) - 0.5)) * CELL;
    const size = 2.9 + 1.1 * hash(nx, ny, nz, 11) + 1.3 * tumor;
    const nucleus = 1 - smoothstep(size - 0.8, size + 0.8, Math.hypot(dx, dy, dz));
    if (nucleus > 0) {
      const chromatin = 1 + 0.5 * tumor + 0.5 * (hash(nx, ny, nz, 12) - 0.5);
      h = Math.max(h, nucleus * chromatin);
      e *= 1 - 0.6 * nucleus;
    }
  }
  const k = tissue * inTissue;
  out[0] = h * k;
  out[1] = e * k;
}

/** 生成一块；全空返回 null。粗层在体素内取多个点求平均，近似真实的降采样。 */
export function phantomBrick(level: Level, [bx, by, bz]: Vec3, base: Vec3, ext: Vec3): Uint8Array<ArrayBuffer> | null {
  const out = new Uint8Array(BRICK_BYTES);
  const stain = new Float64Array(2);
  const [sx, sy, sz] = level.spacing;
  const n = level.spacing.map((s, i) => (s > base[i] ? 2 : 1)) as Vec3;
  const inv = 1 / (n[0] * n[1] * n[2]);
  let empty = true;
  let o = 0;
  for (let k = 0; k < STORED; k++) {
    const vz = storedToVoxel(bz, k, level.dims[2]);
    for (let j = 0; j < STORED; j++) {
      const vy = storedToVoxel(by, j, level.dims[1]);
      for (let i = 0; i < STORED; i++, o += 4) {
        const vx = storedToVoxel(bx, i, level.dims[0]);
        let r = 0, g = 0, b = 0;
        for (let c = 0; c < n[2]; c++)
          for (let d = 0; d < n[1]; d++)
            for (let a = 0; a < n[0]; a++) {
              stainAt((vx + (a + 0.5) / n[0]) * sx, (vy + (d + 0.5) / n[1]) * sy, (vz + (c + 0.5) / n[2]) * sz, ext, stain);
              const [h, e] = stain;
              if (h === 0 && e === 0) {
                r += 1; g += 1; b += 1;
              } else {
                r += Math.exp(-(h * HEMATOXYLIN[0] + e * EOSIN[0]));
                g += Math.exp(-(h * HEMATOXYLIN[1] + e * EOSIN[1]));
                b += Math.exp(-(h * HEMATOXYLIN[2] + e * EOSIN[2]));
              }
            }
        r *= inv; g *= inv; b *= inv;
        const a = r > 0.999 && g > 0.999 && b > 0.999 ? 0 : Math.round(density(r, g, b) * 255);
        out[o] = Math.round(r * 255);
        out[o + 1] = Math.round(g * 255);
        out[o + 2] = Math.round(b * 255);
        out[o + 3] = a;
        if (a > 0) empty = false;
      }
    }
  }
  return empty ? null : out;
}
