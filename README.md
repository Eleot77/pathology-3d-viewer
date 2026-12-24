# 三维病理 Viewer

**在线 Demo：<https://eleot77.github.io/pathology-3d-viewer/>**（需要支持 WebGPU 的浏览器，如新版 Chrome 或 Edge）

浏览器里的三维虚拟显微镜。用 WebGPU 渲染 H&E 染色的体数据，显存占用由预算决定，数据可以比显存预算大。

默认数据是一块真实的人体皮肤黑色素瘤：66 张连续切片，自行配准后合成 6091 × 3840 × 66 的彩色体数据。另有程序生成的**合成数据**用于测试。

![三种对齐方式的侧面对比](docs/images/alignment.png)

上：不对齐。中：只对轮廓。下：轮廓加内部内容。每行一张切片，纵向放大显示。

## 运行

需要 Node.js 和支持 WebGPU 的浏览器。

```bash
npm install
npm run dev
```

没有转换过数据时会自动显示合成数据。生成真实数据（约 5 分钟，需要约 10 GB 临时空间）：

```bash
python3 -m venv .venv && .venv/bin/pip install -r tools/requirements.txt
mkdir -p data/melanoma/slices
curl -L -o data/melanoma/slices/cropped_slices.zip "https://zenodo.org/api/records/8155124/files/cropped_slices.zip/content"
.venv/bin/python tools/thumbs.py data/melanoma/slices/cropped_slices.zip data/melanoma/thumbs
.venv/bin/python tools/align.py data/melanoma/thumbs data/melanoma/align
.venv/bin/python tools/elastic.py data/melanoma/slices/cropped_slices.zip data/melanoma/thumbs data/melanoma/align
.venv/bin/python tools/convert.py data/melanoma/slices/cropped_slices.zip data/melanoma/thumbs data/melanoma/align public/volumes/melanoma
```

URL 参数：`data=phantom` 强制使用合成数据，`size` 为合成数据的面内体素数（默认 512，Z 取其 1/4），`budget` 为显存预算 MB（默认 512，也可以在界面上切换）。
`stress` 为压力测试数据（1、12、97，单位 GB），`bench` 自动运行性能测试，`skip=0` 关闭空白跳步。

```bash
npm test
```

## 配准结果

分两步：先做刚性配准（平移和旋转），再做弹性配准（平滑的局部形变）。

### 刚性配准

在组织内部比较相邻切片的纹理相关系数（1 为完全一致），轮廓不参与计算。统一缩到 10 µm/px。

| 方法 | 相邻切片 | 相隔 3 片 |
|---|---|---|
| 只对轮廓 | 0.75 | 0.59 |
| 轮廓加内容 | 0.78 | 0.66 |
| 数据作者提供的模型 | 0.46 | 0.26 |

- 不对齐时，相邻切片为 0.16（在 8 µm/px 下测得）。
- 作者的模型缩小时可能没有做平滑，这会拉低它的分数，所以差距不能全算作配准的功劳。
- 切片编号中缺 2_05_c、2_07_b、2_12_c。是否真的缺片不确定，目前按连续处理。

### 弹性配准

把组织分成小块，测量它与邻近切片同一位置错开多少。检验用的位置和参数与求解时不同。

| | 刚性 | 刚性 + 弹性 |
|---|---|---|
| 相邻切片错位，中位数 | 13.0 µm | 2.5 µm |
| 相邻切片错位，最差 10% 高于 | 33.6 µm | 7.9 µm |
| 相隔 3 片的错位（未参与求解） | 27.7 µm | 13.6 µm |

![斜切 15° 的前后对比](docs/images/oblique.png)

上：只有刚性配准。下：加上弹性配准。

- 只统计能可靠匹配上的小块；撕裂、褶皱等匹配不上的地方不在内。
- 用已知答案的数据测试（`tools/elastic.py --selftest`）：逐张乱跳的错位去掉 92%，但贯穿整叠的缓慢倾斜也只保留了 63%。也就是说，组织真实的整体倾斜会被部分拉直，不适合用来做精确的三维形态测量。

## 性能实测

三档数据都用 512 MB 预算。这台电脑放不下真正的 100 GB 切片数据，所以 12 GB 和 97 GB 两档是把黑色素瘤数据重复拼接出来的，1 GB 档是它的局部。显存管理、加载和渲染走的是同一套代码，但磁盘上读的是同一份文件。

| 最细层未压缩 | 已分配显存 | 首个完整画面 | 首屏加载完 | 全景旋转 | 推近到细胞级 | 贴近绕行 | 切面扫描 |
|---|---|---|---|---|---|---|---|
| 1.1 GB | 506 MB | 0.3 s | 1.8 s | 60 fps / 4.6 ms | 60 / 4.3 | 60 / 3.8 | 60 / 4.0 |
| 12.1 GB | 506 MB | 1.8 s | 2.9 s | 60 fps / 3.2 ms | 60 / 6.3 | 60 / 10.7 | 60 / 3.3 |
| 96.6 GB | 510 MB | 1.0 s | 2.9 s | 60 fps / 6.3 ms | 60 / 10.4 | 59.5 / 12.4 | 59.8 / 5.9 |

每格为平均帧率 / 三维视图的平均 GPU 耗时。这一轮单帧最长 33 ms。

- 设备：i5-12400F，Radeon RX 6650 XT 8 GB，macOS，Chrome 158（无界面模式，60 Hz），三维画布 1958×1514。
- 上表的数据由本机开发服务器提供，已关闭浏览器缓存，但操作系统可能缓存了文件。
- “首个完整画面”是最粗的几层到齐、画面没有空洞；“首屏加载完”是当前视角所需的块全部到齐。
- 已分配显存只计块池和页表，不含画布等浏览器开销。
- 如果不按需加载，把有内容的块全部装入显存，默认数据需要 2.0 GB，97 GB 档需要 29.2 GB。界面右侧“显存预算”会显示这个数。
- 97 GB 档在细胞级转动时，三维画面的分辨率会临时降到一半，停下即恢复。不降的话贴近绕行为 30 fps / 31 ms。
- 97 GB 档停在细胞级时，三维视图比理想精度粗 0.75 级，因为更细就会超出 512 MB。切面视图不受影响。
- 关掉空白跳步（`skip=0`），97 GB 档推近时的 GPU 耗时从 14.0 ms 升到 29.8 ms（早期版本，两次测试其他条件相同，尚无动态分辨率）。

线上首次打开（GitHub Pages，全新浏览器、无缓存，经代理访问，各测一次）：

| | 首个完整画面 | 首屏加载完 |
|---|---|---|
| 默认数据 | 4.3 s | 7.1 s |
| 97 GB 压力测试 | 2.4 s | 5.8 s |

先测的是默认数据，当时刚发布，CDN 尚未缓存；97 GB 档读的是同一批文件，随后测，占了便宜。中国大陆直连的速度没有测。

复现：`npm run dev` 后打开 `?stress=97&bench`，约 40 秒后结果输出到浏览器控制台。`stress` 可选 1、12、97。

## 数据来源

Kurz, Krahl, Brinker (2023), [A 3-dimensional histology computer model of malignant melanoma](https://zenodo.org/records/8155124)，[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)。
本项目做过的修改：重新配准、去除背景和离散碎片、统一各片染色深浅、有损 JPEG 压缩。

### 体素大小

1 × 1 × 3 µm，出自[论文](https://doi.org/10.1016/j.ejca.2023.113294)的方法部分：

- 切片厚 3 µm，用 Leica Aperio AT2 扫描，原始分辨率 0.25 µm/像素（40×）。
- 数据作者因对齐算法的计算量限制，把图像缩小到 1 µm/像素。所以这份数据的清晰度约相当于 10×，不是原始扫描的清晰度。
- 旁证：4 张切片上自动检出的约 5800 个较圆的细胞核，直径中位数 5.5–5.8 像素，按 1 µm/像素换算符合小细胞核的常见大小。

## 文档

- [方案与结构](docs/PLAN.md)
- [关键原理](docs/PRINCIPLES.md)
