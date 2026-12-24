import { atlasSlots, BRICK_BYTES, brickCount, pageKey, STORED, type Vec3 } from '../volume/layout';
import type { VolumeSource } from '../volume/source';
import { BrickCache } from './brickCache';

const PAGE_MISSING = 0;
const PAGE_EMPTY = 1 << 30;
const PAGE_RESIDENT = 2 << 30;

/**
 * 显存里的块池，思路等同操作系统的虚拟内存：
 *   atlas     一张大 3D 纹理，切成等大的槽位（物理页）
 *   pageTable 每个逻辑块一项，记录它在哪个槽位，或者未加载 / 全空
 * 显存占用由预算决定，与数据总量无关。
 */
export class BrickAtlas {
  readonly texture: GPUTexture;
  readonly pageTable: GPUBuffer;
  readonly slots: Vec3;
  readonly allocatedBytes: number;
  readonly pages: number;
  readonly cache: BrickCache;
  /** 页表在内存中的副本 */
  private entries: Uint32Array<ArrayBuffer>;

  constructor(private device: GPUDevice, source: VolumeSource, filled: number, budgetBytes: number) {
    const { levels } = source.info;
    this.pages = brickCount(levels);
    const tableBytes = this.pages * 4;
    this.slots = atlasSlots(filled, budgetBytes - tableBytes, device.limits.maxTextureDimension3D);
    const capacity = this.slots[0] * this.slots[1] * this.slots[2];
    this.cache = new BrickCache(capacity, this.pages);
    this.texture = device.createTexture({
      label: 'brick atlas',
      dimension: '3d',
      size: this.slots.map((n) => n * STORED),
      format: 'rgba8unorm',
      // RENDER_ATTACHMENT 并不用来渲染：有了它，Chrome 首次写入前会用渲染通道清零；
      // 否则会申请一块与整张纹理等大的临时缓冲，大预算下直接超过 maxBufferSize。
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.pageTable = device.createBuffer({
      label: 'page table',
      size: tableBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.allocatedBytes = capacity * BRICK_BYTES + tableBytes;
    this.entries = new Uint32Array(this.pages);
    // 数据源事先知道哪些块全空时一次写好，光线从第一帧起就能跳过它们。
    if (source.isEmpty) {
      for (let p = 0; p < this.pages; p++) if (source.isEmpty(pageKey(levels, p))) this.entries[p] = PAGE_EMPTY;
    }
    device.queue.writeBuffer(this.pageTable, 0, this.entries);
  }

  /** 装下全部内容需要的显存，含页表。slack 为真时按槽位网格取整，作为预算使用时保证装得下。 */
  static fullBytes(filled: number, pages: number, maxDim: number, slack = false): number {
    const [x, y, z] = slack ? atlasSlots(filled, Infinity, maxDim) : [filled, 1, 1];
    return x * y * z * BRICK_BYTES + pages * 4;
  }

  destroy(): void {
    this.texture.destroy();
    this.pageTable.destroy();
  }

  isMissing(page: number): boolean {
    return this.entries[page] === PAGE_MISSING;
  }

  private setEntry(page: number, entry: number): void {
    this.entries[page] = entry;
    this.device.queue.writeBuffer(this.pageTable, page * 4, this.entries, page, 1);
  }

  /** 写入一块，必要时淘汰最久未用的块。所有槽位都在使用时返回 false。 */
  insert(page: number, voxels: Uint8Array<ArrayBuffer> | null, frame: number, pinned: boolean): boolean {
    if (!voxels) {
      this.setEntry(page, PAGE_EMPTY);
      return true;
    }
    const place = this.cache.allocate(page, frame, pinned);
    if (!place) return false;
    // 队列中的写入按顺序执行，且都在下一帧绘制之前完成，不会画到换了一半的块。
    if (place.evicted !== null) this.setEntry(place.evicted, PAGE_MISSING);
    const [nx, ny] = this.slots;
    const x = place.slot % nx, y = Math.floor(place.slot / nx) % ny, z = Math.floor(place.slot / (nx * ny));
    this.device.queue.writeTexture(
      { texture: this.texture, origin: [x * STORED, y * STORED, z * STORED] },
      voxels,
      { bytesPerRow: STORED * 4, rowsPerImage: STORED },
      [STORED, STORED, STORED],
    );
    this.setEntry(page, PAGE_RESIDENT | x | (y << 10) | (z << 20));
    return true;
  }
}
