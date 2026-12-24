import { runBench } from './bench';
import { OrbitCamera } from './camera';
import { BrickAtlas } from './gpu/brickAtlas';
import { Renderer, type Appearance } from './gpu/renderer';
import { MotionScale } from './gpu/motionScale';
import { Streamer } from './gpu/streamer';
import { SlicePlane } from './plane';
import { attachPointer } from './ui/pointer';
import { HttpSource } from './volume/httpSource';
import { RegionSource } from './volume/regionSource';
import { PhantomSource } from './volume/phantomSource';
import { brickCount, type Vec3 } from './volume/layout';
import { filledBricks, type VolumeSource } from './volume/source';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const MB = 1024 * 1024;
/** 显存预算范围，MB */
const MIN_BUDGET = 64;
const MAX_BUDGET = 4096;

const formatBytes = (n: number) => (n < 1024 * MB ? `${Math.round(n / MB)} MB` : `${(n / MB / 1024).toFixed(1)} GB`);

function fail(message: string): void {
  $('error').textContent = message;
  $('error').hidden = false;
}

/** URL 参数，如 ?size=1024&budget=256 */
function intParam(name: string, fallback: number, min: number, max: number): number {
  const v = Number(new URLSearchParams(location.search).get(name) ?? NaN);
  return Number.isFinite(v) ? Math.round(Math.min(max, Math.max(min, v))) : fallback;
}

/** 真实数据补白到能与分块对齐的尺寸，作为拼接单元 */
const TILE: Vec3 = [6144, 3840, 64];
/** ?stress=1、12、97，数字为最细层未压缩的 GB 数 */
const STRESS: Record<string, { name: string; dims: Vec3; origin: Vec3 }> = {
  1: { name: '压力测试：黑色素瘤数据的局部', dims: [2048, 2048, 64], origin: [2048, 1024, 0] },
  12: { name: '压力测试：黑色素瘤数据沿 Z 重复 2 份', dims: [6144, 3840, 128], origin: [0, 0, 0] },
  97: { name: '压力测试：黑色素瘤数据重复 16 份（2×2×4）', dims: [12288, 7680, 256], origin: [0, 0, 0] },
};

/** 小屏上设置面板默认收起，由悬浮按钮打开；大屏上面板一直可见，这两个按钮不显示。 */
function setUpSettingsPanel(): void {
  const open = $('settings-open'), close = $('settings-close');
  const toggle = (show: boolean) => {
    document.body.classList.toggle('settings-shown', show);
    open.setAttribute('aria-expanded', String(show));
    (show ? close : open).focus({ preventScroll: true });
  };
  open.addEventListener('click', () => toggle(true));
  close.addEventListener('click', () => toggle(false));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && document.body.classList.contains('settings-shown')) toggle(false);
  });
}

async function start(): Promise<void> {
  setUpSettingsPanel();
  if (!navigator.gpu) return fail('这个浏览器不支持 WebGPU。请用新版 Chrome、Edge 或 Safari 打开。');
  $('name').textContent = '正在连接显卡…';
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) return fail('没有找到可用的显卡。请检查浏览器的硬件加速是否开启。');
  const device = await adapter.requestDevice({
    requiredFeatures: adapter.features.has('timestamp-query') ? ['timestamp-query'] : [],
  });
  device.addEventListener('uncapturederror', (e) => fail(`渲染出错：${e.error.message}`));
  void device.lost.then((info) => {
    if (info.reason !== 'destroyed') fail('显卡连接中断，请刷新页面。');
  });

  performance.mark('gpu-ready');
  $('name').textContent = '正在读取数据…';

  const size = intParam('size', 512, 64, 2048);
  // 默认读取转换好的真实数据；没有数据或指定 ?data=phantom 时用模拟数据。
  const query = new URLSearchParams(location.search);
  const stress = STRESS[query.get('stress') ?? ''];
  const phantom = query.get('data') === 'phantom' || query.has('size');
  const real = phantom ? null : await HttpSource.open('volumes/melanoma');
  const source: VolumeSource = real
    ? stress ? new RegionSource(real, stress.name, stress.dims, stress.origin, TILE) : real
    : new PhantomSource([size, size, Math.round(size / 4)], [1, 1, 3]);
  const { info } = source;
  const volumeCanvas = $<HTMLCanvasElement>('volume');
  const sliceCanvas = $<HTMLCanvasElement>('slice');
  const filled = filledBricks(source);
  const pages = brickCount(info.levels);
  const fullBytes = BrickAtlas.fullBytes(filled, pages, device.limits.maxTextureDimension3D);
  /** 显存预算相关的对象，改预算时整组重建 */
  const allocate = (megabytes: number, frame: number) => {
    const atlas = new BrickAtlas(device, source, filled, megabytes * MB);
    const renderer = new Renderer(device, info, atlas, volumeCanvas, sliceCanvas);
    renderer.skipEmpty = query.get('skip') !== '0';
    const streamer = new Streamer(source, atlas, frame);
    renderer.onFeedback = (words, at) => streamer.feedback(words, at);
    return { atlas, renderer, streamer };
  };
  let budget = intParam('budget', 512, MIN_BUDGET, MAX_BUDGET);
  let { atlas, renderer, streamer } = allocate(budget, 0);
  // 薄片数据默认拉伸 Z 轴，否则看起来像一张纸；倍数显示在滑块旁。
  const flat = Math.max(info.extent[0], info.extent[1]) / info.extent[2] > 8;
  $<HTMLInputElement>('stretch').value = flat ? '6' : '1';
  const camera = new OrbitCamera(info.extent);
  camera.stretch = flat ? 6 : 1;
  camera.reset();
  const plane = new SlicePlane(info.extent);
  const look: Appearance = { lighting: true, clip: true, showBricks: false };
  let marker: Vec3 | null = null;
  let spinning = false;
  /** 用户还没平移或缩放过切面时，窗口变化后自动重新适配 */
  let autoFit = true;

  $('name').textContent = info.name + (info.synthetic ? '（合成数据）' : '');
  $('info').textContent =
    `${info.dims.join(' × ')} 体素，${info.spacing.join(' × ')} µm，${info.levels.length} 层分辨率，` +
    `最细层未压缩 ${((info.dims[0] * info.dims[1] * info.dims[2] * 4) / 1e9).toFixed(1)} GB`;

  if (real) {
    for (const [value, text] of [['', '真实数据 6 GB'], ['97', '压力测试 97 GB（重复 16 份）']]) {
      const url = new URL(location.href);
      if (value) url.searchParams.set('stress', value);
      else url.searchParams.delete('stress');
      url.searchParams.delete('bench');
      url.searchParams.delete('budget'); // 回到默认预算，“全部”换到另一份数据并不适用
      const a = Object.assign(document.createElement('a'), { textContent: text, href: url.href });
      if ((query.get('stress') ?? '') === value) a.setAttribute('aria-current', 'page');
      $('datasets').append(a);
    }
    $('datasets').hidden = false;
  }

  if (info.credit) {
    const { text, source: href, license, licenseUrl, changes } = info.credit;
    const link = (label: string, url: string) => Object.assign(document.createElement('a'), { textContent: label, href: url, target: '_blank', rel: 'noopener' });
    $('credit').append('数据：', link(text, href), '，', link(license, licenseUrl), `。已修改：${changes}。`);
  }

  // ---- 按需绘制：没有变化就不画，静止时不占 GPU ----
  let dirty = false;
  let lastFrame = 0;
  let requestedAt = 0;
  let frameMs = 0;
  let statsAt = 0;
  let frameIndex = 0;
  /** 画面最后一次变化的帧号。静止后再画几帧，让反馈查全可见的块 */
  let changedAt = 0;
  let viewChangedAt = -100;
  const motion = new MotionScale();
  let volumeScale = 1;
  const invalidate = () => {
    changedAt = viewChangedAt = frameIndex;
    streamer.viewChanged();
    schedule();
  };
  const schedule = () => {
    if (dirty) return;
    dirty = true;
    requestedAt = performance.now();
    requestAnimationFrame(frame);
  };
  const pixelRatio = () => Math.min(devicePixelRatio, 2);
  const sizeCanvas = (c: HTMLCanvasElement, ratio: number) => {
    const limit = device.limits.maxTextureDimension2D;
    c.width = Math.min(limit, Math.max(1, Math.round(c.clientWidth * ratio)));
    c.height = Math.min(limit, Math.max(1, Math.round(c.clientHeight * ratio)));
  };
  const sizeVolume = () => sizeCanvas(volumeCanvas, pixelRatio() * volumeScale);

  function frame(now: number): void {
    dirty = false;
    const gap = now - lastFrame;
    // 只统计连续绘制的帧。上一帧之后隔了一会儿才有新请求，说明中间是空闲，不是卡顿。
    if (requestedAt - lastFrame < 20) frameMs = frameMs ? frameMs * 0.92 + gap * 0.08 : gap;
    if (spinning) camera.yaw += Math.min(gap, 50) * 0.0004;
    lastFrame = now;

    camera.stretch = Number($<HTMLInputElement>('stretch').value);
    frameIndex++;
    if (streamer.tick(frameIndex)) changedAt = frameIndex;
    const scale = motion.update(frameIndex - viewChangedAt < 8, renderer.gpuMs);
    if (scale !== volumeScale) {
      volumeScale = scale;
      sizeVolume();
    }
    renderer.render(camera, plane, look, pixelRatio(), frameIndex, streamer.bias);
    if (streamer.baseReady) markOnce('first-view');
    const active = streamer.busy || frameIndex - changedAt < 16;
    if (active) schedule();
    else markOnce('view-complete');
    $('progress').hidden = !streamer.busy;
    placeOverlays();
    if (now - statsAt > 250 || !active) {
      statsAt = now;
      showStats();
    }
    if (spinning) invalidate();
  }

  function markOnce(name: string): void {
    if (performance.getEntriesByName(name).length === 0) performance.mark(name);
  }

  function showStats(): void {
    $('fps').textContent = frameMs ? `${(1000 / frameMs).toFixed(0)} fps` : '–';
    $('gpu').textContent = renderer.gpuMs === null ? '不支持' : `${renderer.gpuMs.toFixed(1)} ms`;
    $('memory').textContent = `${(atlas.allocatedBytes / MB).toFixed(0)} / ${budget} MB`;
    const share = Math.min(1, atlas.allocatedBytes / fullBytes);
    ($('share').firstElementChild as HTMLElement).style.width = `${share * 100}%`;
    $('share-text').textContent = `全部装入${source.isEmpty ? '' : '最多'}需要 ${formatBytes(fullBytes)}，现在分配 ${formatBytes(atlas.allocatedBytes)}（${share < 0.1 ? (share * 100).toFixed(1) : Math.round(share * 100)}%）`;
    $('bricks').textContent = `${atlas.cache.resident} / ${atlas.cache.capacity}`;
    $('queue').textContent = streamer.failed ? `${streamer.queued}（${streamer.failed} 块失败）` : String(streamer.queued);
    $('detail').textContent = streamer.bias > 0 ? `降低 ${streamer.bias} 级` : '完整';
  }

  function placeOverlays(): void {
    const vm = $('volume-marker'), sm = $('slice-marker');
    const w = volumeCanvas.clientWidth, h = volumeCanvas.clientHeight;
    const screen = marker && camera.project(marker, w / h);
    vm.hidden = !screen;
    if (screen) vm.style.transform = `translate(${screen[0] * w}px, ${screen[1] * h}px)`;
    sm.hidden = !marker;
    if (marker) {
      const at = plane.locate(marker);
      sm.style.transform = `translate(${sliceCanvas.clientWidth / 2 + at.x}px, ${sliceCanvas.clientHeight / 2 + at.y}px)`;
      sm.classList.toggle('away', at.away > info.spacing[2] / 2);
    }
    const target = plane.perPixel * 100;
    const power = 10 ** Math.floor(Math.log10(target));
    const length = [5, 2, 1].map((m) => m * power).find((l) => l <= target) ?? power;
    ($('scalebar').firstElementChild as HTMLElement).style.width = `${length / plane.perPixel}px`;
    $('scalebar').lastElementChild!.textContent = `${Number(length.toPrecision(2))} µm`;
  }

  // ---- 控件 ----
  const input = (id: string) => $<HTMLInputElement>(id);
  const label = (id: string, text: string) => {
    input(id).nextElementSibling!.textContent = text;
  };
  const degrees = (r: number) => Math.round((r * 180) / Math.PI);

  function syncControls(): void {
    input('depth').value = String(plane.depth);
    input('tilt').value = String(degrees(plane.tilt));
    input('azimuth').value = String(degrees(plane.azimuth));
    label('depth', `${(plane.depth * plane.travel).toFixed(0)} µm`);
    label('tilt', `${degrees(plane.tilt)}°`);
    label('azimuth', `${degrees(plane.azimuth)}°`);
    for (const b of document.querySelectorAll<HTMLButtonElement>('[data-tilt]')) {
      const tilt = Number(b.dataset.tilt), azimuth = Number(b.dataset.azimuth);
      // 倾角为 0 时方位不影响切面
      const on = degrees(plane.tilt) === tilt && (tilt === 0 || degrees(plane.azimuth) === azimuth);
      b.setAttribute('aria-pressed', String(on));
    }
    look.lighting = input('lighting').checked;
    look.clip = input('clip').checked;
    look.showBricks = input('show-bricks').checked;
    spinning = input('spin').checked;
    label('stretch', `${input('stretch').value}×`);
    invalidate();
  }

  $('controls').addEventListener('submit', (e) => e.preventDefault());
  $('controls').addEventListener('input', (e) => {
    const id = (e.target as HTMLElement).id;
    plane.depth = Number(input('depth').value);
    if (id === 'tilt' || id === 'azimuth') {
      plane.tilt = (Number(input('tilt').value) * Math.PI) / 180;
      plane.azimuth = (Number(input('azimuth').value) * Math.PI) / 180;
      plane.recenter();
    }
    syncControls();
  });
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-tilt]')) {
    b.addEventListener('click', () => {
      plane.tilt = (Number(b.dataset.tilt) * Math.PI) / 180;
      plane.azimuth = (Number(b.dataset.azimuth) * Math.PI) / 180;
      plane.depth = 0.5;
      autoFit = true;
      plane.fit(sliceCanvas.clientWidth, sliceCanvas.clientHeight);
      syncControls();
    });
  }

  // ---- 显存预算 ----
  const budgetButtons = $('budgets');
  const fullBudget = Math.ceil(BrickAtlas.fullBytes(filled, pages, device.limits.maxTextureDimension3D, true) / MB);
  const showBudget = () => {
    for (const b of budgetButtons.querySelectorAll('button')) b.setAttribute('aria-pressed', String(Number(b.value) === budget));
  };
  const setBudget = async (megabytes: number) => {
    const previous = budget;
    const replace = (value: number) => {
      renderer.destroy();
      atlas.destroy();
      ({ atlas, renderer, streamer } = allocate(value, frameIndex));
      budget = value;
      showBudget();
      invalidate();
    };
    $('budget-error').hidden = true;
    device.pushErrorScope('out-of-memory');
    replace(megabytes);
    if (await device.popErrorScope()) {
      if (budget === megabytes) replace(previous);
      $('budget-error').hidden = false;
      return;
    }
    const url = new URL(location.href);
    url.searchParams.set('budget', String(megabytes));
    history.replaceState(null, '', url);
  };
  // 不提供 128 MB：高分屏上单是切面视图就能用完它，三维视图会糊到看不清
  const choices = [256, 512, 1024].filter((m) => m < fullBudget).map((m) => [m, m < 1024 ? `${m} MB` : `${m / 1024} GB`] as const);
  if (fullBudget <= MAX_BUDGET) choices.push([fullBudget, '全部']);
  for (const [value, text] of choices) {
    const b = Object.assign(document.createElement('button'), { type: 'button', value: String(value), textContent: text });
    b.addEventListener('click', () => void (value !== budget && setBudget(value)));
    budgetButtons.append(b);
  }
  showBudget();

  // ---- 指针 ----
  attachPointer(volumeCanvas, {
    drag(dx, dy, secondary) {
      if (secondary) camera.pan(dx, dy, volumeCanvas.clientHeight);
      else camera.rotate(dx, dy);
      invalidate();
    },
    zoom(factor) {
      camera.zoom(factor);
      invalidate();
    },
  });
  volumeCanvas.addEventListener('dblclick', () => {
    camera.reset();
    invalidate();
  });

  const inside = (p: Vec3) => p.every((c, i) => c >= 0 && c <= info.extent[i]);
  const describe = (p: Vec3) => {
    const section = Math.min(info.dims[2], Math.floor(p[2] / info.spacing[2]) + 1);
    return `X ${p[0].toFixed(1)}　Y ${p[1].toFixed(1)}　Z ${p[2].toFixed(1)} µm　第 ${section} 张`;
  };
  const idleReadout = () => {
    $('readout').textContent = marker ? `标记：${describe(marker)}` : matchMedia('(pointer: coarse)').matches ? '轻点切面可查看坐标' : '在切面上移动可查看坐标';
  };
  attachPointer(sliceCanvas, {
    drag(dx, dy) {
      autoFit = false;
      plane.center[0] -= dx * plane.perPixel;
      plane.center[1] -= dy * plane.perPixel;
      invalidate();
    },
    zoom(factor, x, y) {
      autoFit = false;
      plane.zoomAt(factor, x, y);
      invalidate();
    },
    hover(x, y) {
      const p = plane.pick(x, y);
      if (inside(p)) $('readout').textContent = describe(p);
      else idleReadout();
    },
    tap(x, y) {
      const p = plane.pick(x, y);
      marker = inside(p) ? p : null;
      idleReadout();
      invalidate();
    },
  });
  sliceCanvas.addEventListener('pointerleave', idleReadout);

  // ---- 尺寸 ----
  const observer = new ResizeObserver(() => {
    sizeVolume();
    sizeCanvas(sliceCanvas, pixelRatio());
    if (autoFit && sliceCanvas.clientWidth > 0) plane.fit(sliceCanvas.clientWidth, sliceCanvas.clientHeight);
    invalidate();
  });
  observer.observe(volumeCanvas);
  observer.observe(sliceCanvas);

  syncControls();
  idleReadout();
  if (query.has('bench')) {
    $<HTMLFieldSetElement>('memory-controls').disabled = true;
    const result = await runBench({
      camera, plane, streamer, invalidate,
      gpuMs: () => renderer.gpuMs,
      scale: () => volumeScale,
      inUse: () => atlas.cache.inUse(frameIndex),
      idle: () => !dirty && !streamer.busy,
    });
    const report = { data: info.name, gigabytes: +((info.dims[0] * info.dims[1] * info.dims[2] * 4) / 1e9).toFixed(1), allocatedMB: Math.round(atlas.allocatedBytes / MB), capacity: atlas.cache.capacity, canvas: `${volumeCanvas.width}x${volumeCanvas.height}`, failed: streamer.failed, ...result };
    console.log(JSON.stringify(report));
    $('readout').textContent = `测试完成：${result.stages.map((x) => `${x.stage} ${x.fps} fps`).join('，')}。详细数据见浏览器控制台`;
    Object.assign(window, { benchReport: report });
  }
}

start().catch((e: unknown) => fail(`启动失败：${e instanceof Error ? e.message : String(e)}`));
