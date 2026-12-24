import { TAN_HALF_FOV, type OrbitCamera } from '../camera';
import type { SlicePlane } from '../plane';
import { BORDER, BRICK, STORED, type Vec3 } from '../volume/layout';
import type { VolumeInfo } from '../volume/source';
import { EOSIN_DUAL, HEMATOXYLIN_DUAL } from '../volume/stain';
import type { BrickAtlas } from './brickAtlas';
import common from './shaders/common.wgsl?raw';
import sliceCode from './shaders/slice.wgsl?raw';
import volumeCode from './shaders/volume.wgsl?raw';

const MAX_LEVELS = 12;
const HEADER_FLOATS = 14 * 4;
/** 反馈抽样的格子边长，与 common.wgsl 的 FEEDBACK_GRID 一致 */
const FEEDBACK_GRID = 8;
const LEVEL_FLOATS = 3 * 4;

export interface Appearance {
  lighting: boolean;
  clip: boolean;
  showBricks: boolean;
}

const vec3 = (v: Vec3) => `vec3f(${v.map((c) => c.toFixed(7)).join(', ')})`;
const constants = `
const BRICK = ${BRICK}.0;
const BORDER = ${BORDER}.0;
const STORED = ${STORED}.0;
const HEMATOXYLIN_DUAL = ${vec3(HEMATOXYLIN_DUAL)};
const EOSIN_DUAL = ${vec3(EOSIN_DUAL)};
`;

/** 两种染料的消光系数（1/µm）：苏木精较浓、伊红较淡，透过伊红染色的部分能看到里面的细胞核 */
const EXTINCTION = { hematoxylin: 0.294, eosin: 0.01536 };

export class Renderer {
  private uniforms = new Float32Array(HEADER_FLOATS + MAX_LEVELS * LEVEL_FLOATS);
  private uniformBuffer: GPUBuffer;
  private bindGroup: GPUBindGroup;
  private volumePipeline: GPURenderPipeline;
  private slicePipeline: GPURenderPipeline;
  private volumeContext: GPUCanvasContext;
  private sliceContext: GPUCanvasContext;
  private timer: { query: GPUQuerySet; resolve: GPUBuffer; read: GPUBuffer; busy: boolean } | null = null;
  private requests: GPUBuffer;
  private readbacks: { buffer: GPUBuffer; busy: boolean }[];
  /** 收到一帧的反馈位图时调用 */
  onFeedback: ((words: Uint32Array, frame: number) => void) | null = null;
  skipEmpty = true;
  /** 三维视图的 GPU 耗时，毫秒。设备不支持时间戳时为 null。 */
  gpuMs: number | null = null;

  constructor(
    private device: GPUDevice,
    private info: VolumeInfo,
    private atlas: BrickAtlas,
    private volumeCanvas: HTMLCanvasElement,
    private sliceCanvas: HTMLCanvasElement,
  ) {
    if (info.levels.length > MAX_LEVELS) throw new Error('层级过多');
    const format = navigator.gpu.getPreferredCanvasFormat();
    const context = (canvas: HTMLCanvasElement) => {
      const ctx = canvas.getContext('webgpu');
      if (!ctx) throw new Error('无法创建 WebGPU 画布');
      ctx.configure({ device, format, alphaMode: 'opaque' });
      return ctx;
    };
    this.volumeContext = context(volumeCanvas);
    this.sliceContext = context(sliceCanvas);

    const layout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '3d' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'storage' } },
      ],
    });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
    const pipeline = (code: string, entryPoint: string) => {
      const module = device.createShaderModule({ code: constants + common + code });
      return device.createRenderPipeline({
        layout: pipelineLayout,
        vertex: { module, entryPoint: 'fullscreen' },
        fragment: { module, entryPoint, targets: [{ format }] },
      });
    };
    this.volumePipeline = pipeline(volumeCode, 'volumeFragment');
    this.slicePipeline = pipeline(sliceCode, 'sliceFragment');

    this.uniformBuffer = device.createBuffer({
      size: this.uniforms.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const requestBytes = Math.ceil(atlas.pages / 32) * 2 * 4;
    this.requests = device.createBuffer({
      label: 'brick requests',
      size: requestBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
    this.readbacks = Array.from({ length: 3 }, () => ({
      buffer: device.createBuffer({ size: requestBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }),
      busy: false,
    }));
    this.bindGroup = device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuffer } },
        { binding: 1, resource: atlas.texture.createView() },
        { binding: 2, resource: device.createSampler({ magFilter: 'linear', minFilter: 'linear' }) },
        { binding: 3, resource: { buffer: atlas.pageTable } },
        { binding: 4, resource: { buffer: this.requests } },
      ],
    });

    if (device.features.has('timestamp-query')) {
      this.timer = {
        query: device.createQuerySet({ type: 'timestamp', count: 2 }),
        resolve: device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }),
        read: device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }),
        busy: false,
      };
    }
    this.writeLevels();
  }

  private writeLevels(): void {
    const ints = new Uint32Array(this.uniforms.buffer);
    this.info.levels.forEach((l, i) => {
      const o = HEADER_FLOATS + i * LEVEL_FLOATS;
      this.uniforms.set(l.spacing, o);
      this.uniforms.set(l.dims, o + 4);
      ints.set([...l.bricks, l.pageOffset], o + 8);
    });
  }

  render(camera: OrbitCamera, plane: SlicePlane, look: Appearance, pixelRatio: number, frame: number, bias: number): void {
    const { width, height } = this.volumeCanvas;
    const { forward, right, up, position } = camera.basis();
    const { u, v, n } = plane.axes();
    const aspect = width / height;
    const f = this.uniforms;
    f.set([...camera.toMicrons(position), (2 * TAN_HALF_FOV) / height], 0);
    f.set([...forward, camera.stretch], 4);
    f.set(right.map((c) => c * TAN_HALF_FOV * aspect), 8);
    f.set(up.map((c) => c * TAN_HALF_FOV), 12);
    f.set([...this.info.extent, this.info.levels.length], 16);
    f.set([...n, plane.offset], 20);
    f.set([...plane.point(...plane.center), plane.perPixel / pixelRatio], 24);
    f.set(u, 28);
    f.set(v, 32);
    f.set([EXTINCTION.hematoxylin, EXTINCTION.eosin, look.lighting ? 1 : 0, 0.02], 36);
    f.set([look.clip ? 1 : 0, 0.8, look.showBricks ? 1 : 0, bias], 40);
    f.set([width, height, this.sliceCanvas.width, this.sliceCanvas.height], 44);
    f.set(this.atlas.slots.map((s) => s * STORED), 48);
    // 每帧换一个抽查位置；步长 29 与 64 互质，64 帧内走遍整个格子且相邻帧隔得远
    const phase = (frame * 29) % (FEEDBACK_GRID * FEEDBACK_GRID);
    f.set([phase % FEEDBACK_GRID, Math.floor(phase / FEEDBACK_GRID), Math.ceil(this.atlas.pages / 32), this.skipEmpty ? 1 : 0], 52);
    this.device.queue.writeBuffer(this.uniformBuffer, 0, f);

    const encoder = this.device.createCommandEncoder();
    const timer = this.timer && !this.timer.busy ? this.timer : null;
    const draw = (ctx: GPUCanvasContext, pipeline: GPURenderPipeline, timed: boolean) => {
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: ctx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store' }],
        ...(timed && timer
          ? { timestampWrites: { querySet: timer.query, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } }
          : {}),
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, this.bindGroup);
      pass.draw(3);
      pass.end();
    };
    draw(this.volumeContext, this.volumePipeline, true);
    draw(this.sliceContext, this.slicePipeline, false);
    if (timer) {
      encoder.resolveQuerySet(timer.query, 0, 2, timer.resolve, 0);
      encoder.copyBufferToBuffer(timer.resolve, 0, timer.read, 0, 16);
    }
    // 读回缓冲都在忙时不清空位图，标记会累积到下一次一起读
    const readback = this.readbacks.find((r) => !r.busy);
    if (readback) {
      encoder.copyBufferToBuffer(this.requests, 0, readback.buffer, 0, this.requests.size);
      encoder.clearBuffer(this.requests);
    }
    this.device.queue.submit([encoder.finish()]);
    if (readback) void this.readFeedback(readback, frame);
    if (timer) void this.readTimer(timer);
  }

  /** 释放显存。调用后不能再绘制。 */
  destroy(): void {
    this.onFeedback = null;
    for (const b of [this.uniformBuffer, this.requests, ...this.readbacks.map((r) => r.buffer)]) b.destroy();
    if (this.timer) {
      this.timer.query.destroy();
      this.timer.resolve.destroy();
      this.timer.read.destroy();
    }
  }

  private async readFeedback(readback: Renderer['readbacks'][number], frame: number): Promise<void> {
    readback.busy = true;
    try {
      await readback.buffer.mapAsync(GPUMapMode.READ);
      this.onFeedback?.(new Uint32Array(readback.buffer.getMappedRange()), frame);
      readback.buffer.unmap();
      readback.busy = false;
    } catch {
      // 设备已丢失，由 device.lost 处理。
    }
  }

  private async readTimer(timer: NonNullable<Renderer['timer']>): Promise<void> {
    timer.busy = true;
    try {
      await timer.read.mapAsync(GPUMapMode.READ);
      const [begin, end] = new BigUint64Array(timer.read.getMappedRange());
      const ms = Number(end - begin) / 1e6;
      timer.read.unmap();
      if (ms > 0) this.gpuMs = this.gpuMs === null ? ms : this.gpuMs * 0.8 + ms * 0.2;
      timer.busy = false;
    } catch {
      // 设备已丢失，不再计时。
      this.timer = null;
    }
  }
}
