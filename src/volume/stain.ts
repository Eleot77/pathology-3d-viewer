import type { Vec3 } from './layout';

/**
 * H&E 颜色模型（Beer–Lambert）：染料像滤镜一样吸收光。
 *   透过的光 = exp(-(H浓度·H吸收色 + E浓度·E吸收色))
 * 取负对数得到光密度 OD，OD 对浓度是线性的，解一个 3×3 方程组就能拆出两种染料。
 * 吸收向量为 Ruifrok & Johnston 颜色反卷积的常用值。真实切片因染色批次不同需重新标定。
 */
const normalize = (v: Vec3): Vec3 => {
  const l = Math.hypot(...v);
  return [v[0] / l, v[1] / l, v[2] / l];
};
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export const HEMATOXYLIN = normalize([0.65, 0.7, 0.29]);
export const EOSIN = normalize([0.07, 0.99, 0.11]);

// 第三个方向取两者叉积，作为“残差”。对偶基：dot(OD, H_DUAL) 即 H 的浓度。
const residual = normalize(cross(HEMATOXYLIN, EOSIN));
const det = dot(HEMATOXYLIN, cross(EOSIN, residual));
const scale = (v: Vec3, k: number): Vec3 => [v[0] * k, v[1] * k, v[2] * k];
export const HEMATOXYLIN_DUAL = scale(cross(EOSIN, residual), 1 / det);
export const EOSIN_DUAL = scale(cross(residual, HEMATOXYLIN), 1 / det);

/** 颜色转浓度，与着色器里的 unmix 相同。 */
export function unmix(rgb: Vec3): [number, number] {
  const od = rgb.map((c) => -Math.log(Math.max(c, 1 / 255))) as Vec3;
  return [Math.max(0, dot(od, HEMATOXYLIN_DUAL)), Math.max(0, dot(od, EOSIN_DUAL))];
}

/** 组织密度：平均光密度，存进 A 通道，供着色器快速判断是否为空白。 */
export function density(r: number, g: number, b: number): number {
  const od = -(Math.log(Math.max(r, 1 / 255)) + Math.log(Math.max(g, 1 / 255)) + Math.log(Math.max(b, 1 / 255))) / 3;
  return Math.min(1, od);
}
