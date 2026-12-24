import { pageKey, type Level } from '../volume/layout';
import type { VolumeSource } from '../volume/source';
import { BrickCache } from './brickCache';

/** 流式加载需要的块池操作；测试时可替换。 */
export interface BrickStore {
  readonly pages: number;
  readonly cache: BrickCache;
  isMissing(page: number): boolean;
  insert(page: number, voxels: Uint8Array<ArrayBuffer> | null, frame: number, pinned: boolean): boolean;
}

const UPLOADS_PER_FRAME = 48;
const MAX_ATTEMPTS = 3;
const MAX_BIAS = 6;
const SETTLE = BrickCache.WINDOW + 4;
/** 调整精度后，等旧精度的使用记录全部过期再判断 */
const ADJUST_WAIT = SETTLE + 4;

/**
 * 按视角加载。每帧收到着色器报告的“这一帧用到或想要的块”，然后：
 *   已在显存 → 刷新使用时间；不在 → 排队加载，粗的优先，画面先完整后清晰
 *   预取的块只在没有急需的块时才加载
 *   想要的总量超过预算 → 提高 bias，让三维视图用更粗的层，而不是反复换进换出
 */
export class Streamer {
  /** 三维视图额外降低的分辨率级数 */
  bias = 0;
  failed = 0;
  private wanted = new Map<number, number>();
  /** 建议预取的块，含已在显存中的，用来判断是否全都放得下 */
  private prefetch = new Map<number, number>();
  private inflight = new Set<number>();
  private ready: { page: number; voxels: Uint8Array<ArrayBuffer> | null }[] = [];
  private attempts = new Map<number, number>();
  private pinned = new Set<number>();
  private levels: Level[];
  private frame = 0;
  private adjustedAt = 0;
  private viewChangedAt = 0;
  private uploadedAt = -100;
  /** 当前视角下已知装得下的最细精度；更细会超预算，视角不变就不再尝试，否则会来回振荡 */
  private biasFloor = 0;
  private settled = false;
  private available = 0;

  constructor(private source: VolumeSource, private store: BrickStore, startFrame = 0) {
    this.frame = this.viewChangedAt = startFrame;
    this.levels = source.info.levels;
    // 最粗的几层常驻：任何位置都至少有模糊的画面可用，不会出现空洞。
    const limit = Math.min(512, store.cache.capacity / 8);
    for (const level of [...this.levels].reverse()) {
      const first = level.pageOffset, last = first + level.bricks[0] * level.bricks[1] * level.bricks[2];
      const pages: number[] = [];
      for (let p = first; p < last && pages.length <= limit; p++) if (store.isMissing(p)) pages.push(p);
      if (this.pinned.size + pages.length > limit && this.pinned.size > 0) break;
      for (const p of pages) this.pinned.add(p);
    }
    this.available = store.cache.capacity;
    this.pump();
  }

  get queued(): number {
    return this.wanted.size + this.inflight.size + this.ready.length;
  }

  /** 是否还需要继续绘制以推进加载 */
  get busy(): boolean {
    return this.inflight.size > 0 || this.ready.length > 0 || !this.settled;
  }

  /** 常驻块是否已全部到位 */
  get baseReady(): boolean {
    for (const p of this.pinned) if (this.store.isMissing(p) && !this.gaveUp(p)) return false;
    return true;
  }

  /** words 为位图：前一半是用到或想要的块，后一半是建议预取的块。 */
  feedback(words: Uint32Array, frame: number): void {
    this.frame = Math.max(this.frame, frame);
    const half = Math.ceil(this.store.pages / 32);
    this.scan(words, 0, half, (page) => {
      if (this.store.isMissing(page)) this.wanted.set(page, frame);
      else this.store.cache.touch(page, frame);
    });
    this.scan(words, half, half, (page) => {
      if (!this.wanted.has(page)) this.prefetch.set(page, frame);
    });
    this.adjust();
  }

  private scan(words: Uint32Array, start: number, count: number, visit: (page: number) => void): void {
    for (let i = 0; i < count; i++) {
      let w = words[start + i];
      while (w) {
        const bit = 31 - Math.clz32(w & -w);
        visit(i * 32 + bit);
        w &= w - 1;
      }
    }
  }

  private gaveUp(page: number): boolean {
    return (this.attempts.get(page) ?? 0) >= MAX_ATTEMPTS;
  }

  /** 相机、切面等变化时调用 */
  viewChanged(): void {
    this.viewChangedAt = this.frame;
    this.biasFloor = 0;
  }

  private get demand(): number {
    return this.store.cache.inUse(this.frame) + this.wanted.size;
  }

  /** 预算有富余，精度还能往回升 */
  private get canRefine(): boolean {
    return this.bias > this.biasFloor && this.demand < this.store.cache.capacity * 0.5;
  }

  private adjust(): void {
    const { cache } = this.store;
    const { demand } = this;
    // 改动之后要等旧的使用记录过期，才能看出新的需求量
    if (this.frame - this.adjustedAt < ADJUST_WAIT) return;
    if (demand > cache.capacity * 0.92 && this.bias < MAX_BIAS) {
      this.bias += demand > cache.capacity * 1.6 ? 0.5 : 0.25;
      if (this.frame - this.viewChangedAt > ADJUST_WAIT) this.biasFloor = this.bias;
    } else if (this.canRefine) this.bias = Math.max(this.biasFloor, this.bias - (demand < cache.capacity * 0.25 ? 0.5 : 0.25));
    else return;
    this.adjustedAt = this.frame;
  }

  /** 每帧调用一次：把到货的块写入显存，再发起新的请求。返回是否有新块写入。 */
  tick(frame: number): boolean {
    this.frame = frame;
    const { cache } = this.store;
    let uploaded = false;
    for (const { page, voxels } of this.ready.splice(0, UPLOADS_PER_FRAME)) {
      // 放不下就丢掉；如果仍然需要，着色器会再次报告
      if (this.store.insert(page, voxels, frame, this.pinned.has(page))) uploaded = true;
    }
    if (uploaded) this.uploadedAt = frame;
    // 视角变了，旧的需求作废，不再浪费带宽
    for (const [page, at] of this.wanted) if (frame - at > SETTLE || !this.store.isMissing(page)) this.wanted.delete(page);
    for (const [page, at] of this.prefetch) if (frame - at > SETTLE) this.prefetch.delete(page);
    this.available = cache.capacity - cache.inUse(frame);
    const launched = this.pump();
    const adjusting = frame - this.adjustedAt <= ADJUST_WAIT && this.adjustedAt > 0;
    // 视角刚变时旧需求还没过期，此时看到的需求量不可信
    const fresh = frame - this.viewChangedAt <= ADJUST_WAIT;
    // 刚写入的块会被当作正在使用；其中可能有旧视角的块，精度还能恢复时要等它们过期
    const recent = this.bias > this.biasFloor && frame - this.uploadedAt <= SETTLE;
    this.settled = !launched && !fresh && !recent && !adjusting && !uploaded && !this.canRefine;
    return uploaded;
  }

  private pump(): boolean {
    const { concurrency } = this.source;
    const room = () => this.inflight.size < concurrency && this.inflight.size + this.ready.length < this.available;
    const before = this.inflight.size;
    const candidates = (pages: Iterable<number>) =>
      [...pages].filter((p) => this.store.isMissing(p) && !this.inflight.has(p) && !this.gaveUp(p) && !this.ready.some((r) => r.page === p));
    if (room()) {
      // 页号越大层级越粗，倒序即先粗后细
      const urgent = [...candidates(this.pinned), ...candidates(this.wanted.keys()).sort((a, b) => b - a)];
      // 正在用的和要预取的加起来放不下时不预取，否则预取的块会互相挤掉，永远加载不完
      const spare = this.store.cache.inUse(this.frame) + this.prefetch.size <= this.store.cache.capacity;
      const queue = urgent.length > 0 ? urgent : spare ? candidates(this.prefetch.keys()) : [];
      for (const page of queue) {
        if (!room()) break;
        this.load(page);
      }
    }
    return this.inflight.size > before;
  }

  private load(page: number): void {
    this.inflight.add(page);
    this.source.loadBrick(pageKey(this.levels, page)).then(
      ({ voxels }) => {
        this.inflight.delete(page);
        this.ready.push({ page, voxels });
      },
      (error: unknown) => {
        this.inflight.delete(page);
        this.attempts.set(page, (this.attempts.get(page) ?? 0) + 1);
        if (this.gaveUp(page)) {
          this.failed++;
          console.error(error);
        }
      },
    );
  }
}
