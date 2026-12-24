import { brickCount, pageKey, type BrickKey, type Level, type Vec3 } from './layout';

export interface VolumeInfo {
  name: string;
  dims: Vec3;
  spacing: Vec3;
  /** 物理尺寸，µm */
  extent: Vec3;
  levels: Level[];
  synthetic: boolean;
  /** 第三方数据的署名，必须显示在界面上 */
  credit?: { text: string; source: string; license: string; licenseUrl: string; changes: string };
}

/** 整份数据里有内容的块。数据源不能预知空块时，按全部块计。 */
export function filledBricks(source: VolumeSource): number {
  const { levels } = source.info;
  const pages = brickCount(levels);
  if (!source.isEmpty) return pages;
  let n = 0;
  for (let p = 0; p < pages; p++) if (!source.isEmpty(pageKey(levels, p))) n++;
  return n;
}

export interface BrickData {
  /** STORED³ 个 RGBA8 体素：RGB 为染色颜色，A 为组织密度。空块为 null。 */
  voxels: Uint8Array<ArrayBuffer> | null;
}

/** 渲染端只认识这个接口。换数据源只需新增一个实现。 */
export interface VolumeSource {
  readonly info: VolumeInfo;
  readonly concurrency: number;
  /** 事先知道哪些块全空时提供，可省去加载 */
  isEmpty?(key: BrickKey): boolean;
  loadBrick(key: BrickKey): Promise<BrickData>;
}
