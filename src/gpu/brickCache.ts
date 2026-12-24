const FREE = -1;
const PINNED = 0xffffffff;

/**
 * 槽位分配与淘汰，不涉及 GPU。
 * 淘汰规则：最久没被用到的先走（LRU）；常驻块和近几帧还在用的块不动。
 */
export class BrickCache {
  /** 最近这么多帧内用过的块视为“正在使用”。反馈每帧只抽查部分像素，要留出余量。 */
  static readonly WINDOW = 12;
  private slotPage: Int32Array;
  private slotUsed: Uint32Array;
  private pageSlot: Int32Array;
  private used = 0;

  constructor(readonly capacity: number, pages: number) {
    this.slotPage = new Int32Array(capacity).fill(FREE);
    this.slotUsed = new Uint32Array(capacity);
    this.pageSlot = new Int32Array(pages).fill(FREE);
  }

  get resident(): number {
    return this.used;
  }

  has(page: number): boolean {
    return this.pageSlot[page] !== FREE;
  }

  touch(page: number, frame: number): void {
    const slot = this.pageSlot[page];
    if (slot !== FREE && this.slotUsed[slot] !== PINNED) this.slotUsed[slot] = frame;
  }

  private busy(slot: number, frame: number): boolean {
    const used = this.slotUsed[slot];
    return used === PINNED || used + BrickCache.WINDOW > frame;
  }

  /** 正在使用（不可淘汰）的槽位数 */
  inUse(frame: number): number {
    let n = 0;
    for (let s = 0; s < this.used; s++) if (this.busy(s, frame)) n++;
    return n;
  }

  /** 为一页分配槽位。没有可淘汰的槽位时返回 null，调用方应放弃这一块。 */
  allocate(page: number, frame: number, pinned: boolean): { slot: number; evicted: number | null } | null {
    let slot = FREE;
    let evicted: number | null = null;
    if (this.used < this.capacity) {
      slot = this.used++;
    } else {
      let oldest = Infinity;
      for (let s = 0; s < this.capacity; s++) {
        if (this.slotUsed[s] < oldest && !this.busy(s, frame)) {
          oldest = this.slotUsed[s];
          slot = s;
        }
      }
      if (slot === FREE) return null;
      evicted = this.slotPage[slot];
      this.pageSlot[evicted] = FREE;
    }
    this.slotPage[slot] = page;
    this.pageSlot[page] = slot;
    this.slotUsed[slot] = pinned ? PINNED : frame;
    return { slot, evicted };
  }
}
