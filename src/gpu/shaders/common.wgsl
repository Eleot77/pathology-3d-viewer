// 所有位置都用真实物理坐标 µm；Z 轴拉伸只影响相机，不影响数据和切面。
struct Level {
  spacing: vec4f,  // xyz: 体素尺寸 µm
  dims: vec4f,     // xyz: 体素数
  bricks: vec4u,   // xyz: 块数, w: 页表起始下标
}

struct Uniforms {
  camPos: vec4f,       // xyz: 相机位置 µm, w: 每像素张角
  camForward: vec4f,   // xyz, w: Z 轴拉伸倍数
  camRight: vec4f,     // 已乘 tan(fov/2)·宽高比
  camUp: vec4f,        // 已乘 tan(fov/2)
  extent: vec4f,       // xyz: 物理尺寸 µm, w: 层数
  plane: vec4f,        // xyz: 单位法向 n, w: d，平面为 dot(n,p)=d
  sliceCenter: vec4f,  // xyz: 切面视图中心 µm, w: 每像素 µm
  sliceU: vec4f,
  sliceV: vec4f,
  appearance: vec4f,   // x: 苏木精消光系数, y: 伊红消光系数 (1/µm), z: 光照, w: 组织阈值
  options: vec4f,      // x: 剖开, y: 步长/体素, z: 显示分块, w: 三维视图额外降低的级数
  viewport: vec4f,     // xy: 三维视图像素, zw: 切面视图像素
  atlasTexels: vec4f,
  feedback: vec4f,     // xy: 本帧抽查的像素相位, z: 位图前一半的字数, w: 跳过空白
  levels: array<Level, 12>,
}

@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var atlas: texture_3d<f32>;
@group(0) @binding(2) var linearSampler: sampler;
@group(0) @binding(3) var<storage, read> pageTable: array<u32>;
// 位图，每块一位。前一半：本帧用到或想要的块；后一半：建议预取的块
@group(0) @binding(4) var<storage, read_write> requests: array<atomic<u32>>;

const BACKGROUND = vec3f(0.075, 0.078, 0.090);
const ACCENT = vec3f(0.36, 0.80, 0.72);

struct Sample {
  rgba: vec4f,   // rgb: 染色颜色, a: 组织密度
  level: u32,    // 实际用到的层
  found: bool,
  empty: bool,
}

@vertex fn fullscreen(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  // 一个盖住全屏的大三角形，比两个三角形拼矩形少一条对角线上的重复着色。
  return vec4f(f32((i << 1u) & 2u) * 2.0 - 1.0, f32(i & 2u) * 2.0 - 1.0, 0.0, 1.0);
}

// 屏幕上一个像素对应 footprint µm 时，用体素尺寸与之相当的层即可，再细也看不出来。
fn levelFor(footprint: f32, bias: f32) -> u32 {
  let s = u.levels[0].spacing.xyz;
  let finest = min(s.x, min(s.y, s.z));
  return u32(clamp(floor(log2(max(footprint / finest, 1.0)) + 0.3 + bias), 0.0, u.extent.w - 1.0));
}

// 查页表 → 换算到块池坐标 → 硬件三线性插值。缺块时改用更粗的一层。
fn sampleVolume(p: vec3f, wanted: u32) -> Sample {
  let count = u32(u.extent.w);
  for (var l = wanted; l < count; l++) {
    let level = u.levels[l];
    let voxel = clamp(p / level.spacing.xyz, vec3f(0.5), level.dims.xyz - 0.5);
    let brick = vec3u(voxel / BRICK);
    let page = pageTable[level.bricks.w + brick.x + level.bricks.x * (brick.y + level.bricks.y * brick.z)];
    let state = page >> 30u;
    if (state == 0u) { continue; }
    if (state == 1u) { return Sample(vec4f(1.0, 1.0, 1.0, 0.0), l, true, true); }
    let slot = vec3f(vec3u(page & 1023u, (page >> 10u) & 1023u, (page >> 20u) & 1023u));
    let local = voxel - vec3f(brick) * BRICK + BORDER;
    let uvw = (slot * STORED + local) / u.atlasTexels.xyz;
    return Sample(textureSampleLevel(atlas, linearSampler, uvw, 0.0), l, true, false);
  }
  return Sample(vec4f(1.0, 1.0, 1.0, 0.0), count - 1u, false, false);
}

// 每帧只在 8×8 格子里抽一个像素报告。一块通常覆盖几十个像素，几帧内就能查全。
const FEEDBACK_GRID = 8u;
fn reports(pixel: vec4f) -> bool {
  return all(vec2u(pixel.xy) % FEEDBACK_GRID == vec2u(u.feedback.xy));
}

// 报告 p 处需要的块：沿着与 sampleVolume 相同的路径，缺的都标上，直到找到能用的一层。
fn request(p: vec3f, wanted: u32, prefetch: bool) {
  let count = u32(u.extent.w);
  let base = select(0u, u32(u.feedback.z), prefetch);
  for (var l = wanted; l < count; l++) {
    let level = u.levels[l];
    let voxel = clamp(p / level.spacing.xyz, vec3f(0.5), level.dims.xyz - 0.5);
    let brick = vec3u(voxel / BRICK);
    let page = level.bricks.w + brick.x + level.bricks.x * (brick.y + level.bricks.y * brick.z);
    let state = pageTable[page] >> 30u;
    if (state == 1u) { return; }
    atomicOr(&requests[base + (page >> 5u)], 1u << (page & 31u));
    if (state == 2u) { return; }
  }
}

fn levelTint(l: u32) -> vec3f {
  let palette = array<vec3f, 5>(
    vec3f(0.30, 0.75, 0.55), vec3f(0.95, 0.75, 0.25), vec3f(0.93, 0.45, 0.25),
    vec3f(0.80, 0.30, 0.55), vec3f(0.45, 0.40, 0.90));
  return palette[min(l, 4u)];
}

// 调试显示：按所用层级着色，并画出块边界。
fn brickOverlay(color: vec3f, p: vec3f, l: u32, footprint: f32) -> vec3f {
  let size = u.levels[l].spacing.xyz * BRICK;
  let toEdge = abs(fract(p / size - 0.5) - 0.5) * size;
  // 与切面平行的块边界不画，否则整个面都会被染色。
  let facing = abs(u.plane.xyz) > vec3f(0.99);
  let d = select(toEdge, vec3f(1e9), facing);
  let line = 1.0 - smoothstep(0.5, 1.5, min(d.x, min(d.y, d.z)) / footprint);
  return mix(mix(color, levelTint(l), 0.28), levelTint(l) * 0.7, line);
}
