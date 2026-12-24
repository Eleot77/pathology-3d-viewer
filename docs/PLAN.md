# 方案

## 结构

```
src/
  volume/            数据层，不依赖 GPU
    layout.ts        多分辨率层级、分块坐标计算（纯函数）
    source.ts        VolumeSource 接口：换数据源只换这一层
    stain.ts         H&E 染色的颜色模型（合成与分解）
    phantom.ts       模拟组织：任意坐标都能直接算出颜色
    phantomSource.ts 用 Worker 池生成模拟数据块
    regionSource.ts  裁剪或重复拼接已有数据，用于压力测试
    httpSource.ts    按 HTTP Range 读取转换好的真实数据，Worker 解码
  gpu/
    brickAtlas.ts    显存块池和页表，受显存预算约束
    brickCache.ts    槽位分配与 LRU 淘汰（纯逻辑）
    streamer.ts      按着色器反馈加载、预取、控制精度
    motionScale.ts   转动时的动态分辨率
    renderer.ts      两个视图的绘制和 GPU 计时
    shaders/         common（取样）、volume（体渲染）、slice（切面）
  bench.ts           固定路线的性能测试
  camera.ts plane.ts 轨道相机、切面几何
  ui/                指针交互
tools/               Python：缩小、配准、转换切片
tests/               数据层与几何的单元测试
```

## 里程碑 1 的范围

- 三维视图：旋转、平移、缩放；两种染料的不透明度分开计算（固定值）
- 切面：任意角度和深度，三维里剖开，右侧同步显示显微镜视图
- 定位：在切面上点击，两个视图同时标出位置和微米坐标
- 数据层：32³ 分块、多分辨率、显存预算；缺细块时自动用粗块顶上

## 里程碑 2 的范围

- 着色器反馈：只加载光线真正用到的块
- LRU 淘汰、切面前后预取、空白跳步
- 需求超过预算时降低三维视图精度；转动时动态分辨率
- 1 / 12 / 97 GB 三档实测，结果见 README

## 尚未做

- 中国大陆直连线上 Demo 的速度
- 97 GB 的真实（非重复）数据
