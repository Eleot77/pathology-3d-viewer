"""把对齐后的切片转成分块、多分辨率的体数据，供 Viewer 通过 HTTP Range 按块读取。

  python tools/convert.py data/melanoma/slices/cropped_slices.zip data/melanoma/thumbs \
      data/melanoma/align public/volumes/melanoma

输出：
  manifest.json   尺寸、体素大小、来源与许可
  index.bin       每块两个 uint32：在所属 pack 中的偏移和长度；长度 0 表示空块
  L<n>.pack       该层所有块首尾相接，每块是一张 JPEG
分块参数和下标顺序必须与 src/volume/layout.ts 一致。
"""
import io
import json
import shutil
import sys
import tempfile
import zipfile
from multiprocessing import Pool
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage as ndi

from align import SCALE, features

Image.MAX_IMAGE_PIXELS = None
BRICK, BORDER = 32, 1
STORED = BRICK + 2 * BORDER
# 一块的 34 层平铺成 6×6 的图。每层补到 40×40，是 JPEG 8×8 编码块的整数倍，层与层之间不会互相渗色。
TILE, GRID = 40, 6
QUALITY = 88
# 出自论文方法部分：片厚 3 µm，扫描为 0.25 µm/像素，发布前缩小到 1 µm/像素
SPACING = (1.0, 1.0, 3.0)
WORKERS = 6


def build_levels(dims, spacing):
    levels, d, s = [], list(dims), list(spacing)
    while True:
        bricks = [-(-n // BRICK) for n in d]
        levels.append({"dims": list(d), "spacing": list(s), "bricks": bricks})
        if bricks == [1, 1, 1]:
            return levels
        halve = [v < 2 * min(s) for v in s]
        d = [-(-n // 2) if h else n for n, h in zip(d, halve)]
        s = [v * 2 if h else v for v, h in zip(s, halve)]


def background(rgb):
    return np.array([np.bincount(rgb[..., c].ravel(), minlength=256)[200:].argmax() + 200 for c in range(3)], np.float32)


def tissue_od(rgb, mask):
    """组织内每个通道的平均光密度，用来统一各片的染色深浅。"""
    od = -np.log(np.clip(rgb.astype(np.float32), 1, None) / background(rgb))
    return np.clip(od, 0, None)[mask > 0.5].mean(0)


def mesh(m, field, stride, x0, y0, size):
    """形变写成网格：每个格子的四角各自映射到原图，格内双线性。x0、y0 须为 stride 的整数倍。"""
    gy, gx = field.shape[:2]
    y, x = np.mgrid[0:gy, 0:gx] * float(stride)
    p = np.stack([x, y], -1) + field
    q = p @ m[:, :2].T + m[:, 2]
    cells = []
    for j in range(-(-size[1] // stride)):
        for i in range(-(-size[0] // stride)):
            r, c = j + y0 // stride, i + x0 // stride
            corners = [q[min(a, gy - 1), min(b, gx - 1)] for a, b in ((r, c), (r + 1, c), (r + 1, c + 1), (r, c + 1))]
            cells.append(((i * stride, j * stride, (i + 1) * stride, (j + 1) * stride), np.concatenate(corners)))
    return cells


def warp(image, cells, size, stride, resample, scale=1):
    whole = tuple(-(-n // stride) * stride for n in size)
    data = [(box, tuple(quad / scale)) for box, quad in cells]
    return image.transform(whole, Image.Transform.MESH, data, resample).crop((0, 0, *size))


def write_slice(job):
    z, name, m, field, stride, box, shape, path, src, thumb, target = job
    rgb = np.asarray(Image.open(io.BytesIO(zipfile.ZipFile(src).read(f"cropped_slices/{name}.png"))).convert("RGB"))
    small = np.load(thumb)
    mask, _ = features(small)
    gain = np.clip(target / tissue_od(small, mask), 0.6, 1.6)
    white = background(small)
    # 亮度查表：扣除玻片底色，并把染色深浅统一到各片的中位水平
    v = np.arange(256, dtype=np.float32)
    lut = np.stack([np.clip(255 * np.minimum(1, np.maximum(v, 1) / white[c]) ** gain[c], 0, 255) for c in range(3)])
    rgb = np.stack([lut[c][rgb[..., c]] for c in range(3)], -1).round().astype(np.uint8)

    size = (shape[2], shape[1])
    cells = mesh(np.array(m), field, stride, *box, size)
    # 先反相再变换：图外补 0，反相回来正好是白色背景
    warped = warp(Image.fromarray(255 - rgb), cells, size, stride, Image.Resampling.BICUBIC)
    soft = ndi.gaussian_filter(ndi.binary_dilation(mask > 0.5, iterations=2).astype(np.float32), 1)
    cover = warp(Image.fromarray((soft * 255).astype(np.uint8)), cells, size, stride, Image.Resampling.BILINEAR, SCALE)
    inverted = np.asarray(warped).astype(np.uint16) * np.asarray(cover)[..., None] // 255
    volume = np.memmap(path, np.uint8, "r+", shape=shape)
    volume[z] = 255 - inverted.astype(np.uint8)
    return z


def halve_slab(job):
    z, src, src_shape, dst, dst_shape, f = job
    a = np.memmap(src, np.uint8, "r", shape=src_shape)
    fx, fy, fz = f
    slab = a[z * fz:(z + 1) * fz].astype(np.float32).mean(0)
    h, w = slab.shape[:2]
    slab = np.pad(slab, ((0, -h % fy), (0, -w % fx), (0, 0)), mode="edge")
    out = slab.reshape(slab.shape[0] // fy, fy, slab.shape[1] // fx, fx, 3).mean((1, 3))
    np.memmap(dst, np.uint8, "r+", shape=dst_shape)[z] = out.round().astype(np.uint8)


def encode_row(job):
    """编码同一 (y, z) 的一排块。"""
    path, shape, by, bz, nx = job
    v = np.memmap(path, np.uint8, "r", shape=shape)

    def index(b, dim):
        return np.clip(np.arange(b * BRICK - BORDER, b * BRICK + BRICK + BORDER), 0, dim - 1)

    iz, iy = index(bz, shape[0]), index(by, shape[1])
    ylo, yhi = iy[0], iy[-1] + 1
    planes = {z: np.asarray(v[z, ylo:yhi]) for z in set(iz.tolist())}
    row = np.stack([planes[z][iy - ylo] for z in iz.tolist()])
    out = []
    for bx in range(nx):
        brick = row[:, :, index(bx, shape[2])]
        if brick.min() >= 250:
            out.append(b"")
            continue
        tiles = np.pad(brick, ((0, GRID * GRID - STORED), (0, TILE - STORED), (0, TILE - STORED), (0, 0)), mode="edge")
        sheet = tiles.reshape(GRID, GRID, TILE, TILE, 3).swapaxes(1, 2).reshape(GRID * TILE, GRID * TILE, 3)
        buffer = io.BytesIO()
        Image.fromarray(sheet).save(buffer, "JPEG", quality=QUALITY, subsampling=0)
        out.append(buffer.getvalue())
    return out


def main(src, thumbs, folder, out):
    t = json.loads((folder / "transforms.json").read_text())
    elastic = np.load(folder / "elastic.npz")
    fields, stride = elastic["field"], int(elastic["stride"])
    slices = t["slices"]
    # 所有组织的公共范围，画布其余部分裁掉
    lo, hi, ods = np.full(2, np.inf), np.full(2, -np.inf), []
    for s in slices:
        small = np.load(thumbs / f"{s['name']}.npy")
        mask, _ = features(small)
        ods.append(tissue_od(small, mask))
        y, x = np.nonzero(mask > 0.5)
        m = np.array(s["canvasToImage"])
        p = np.linalg.solve(m[:, :2], (np.stack([x, y]) + 0.5) * SCALE - m[:, 2:])
        lo, hi = np.minimum(lo, p.min(1)), np.maximum(hi, p.max(1))
    # 形变最多几十微米，留足余量；起点对齐到网格
    margin = 32 + np.abs(fields).max()
    lo, hi = np.floor((lo - margin) / stride) * stride, np.ceil(hi + margin)
    w, h = (hi - lo).astype(int).tolist()
    levels = build_levels((w, h, len(slices)), SPACING)
    target = np.median(ods, 0)
    print("dims", (w, h, len(slices)), "raw RGB GB", round(w * h * len(slices) * 3 / 1e9, 2), "levels", len(levels), flush=True)

    out.mkdir(parents=True, exist_ok=True)
    # 先写到 .tmp，全部完成后再改名，中途失败不会破坏已有数据
    work = Path(tempfile.mkdtemp(prefix="volume-", dir=thumbs.parent))
    index, sizes = [], []
    try:
        with Pool(WORKERS) as pool:
            for i, level in enumerate(levels):
                shape = (level["dims"][2], level["dims"][1], level["dims"][0], 3)
                path = work / f"L{i}.raw"
                np.memmap(path, np.uint8, "w+", shape=shape).flush()
                if i == 0:
                    jobs = [(z, s["name"], s["canvasToImage"], fields[z], stride, lo.astype(int).tolist(), shape, path, src, thumbs / f"{s['name']}.npy", target)
                            for z, s in enumerate(slices)]
                    list(pool.imap_unordered(write_slice, jobs))
                else:
                    f = [round(a / b) for a, b in zip(level["spacing"], levels[i - 1]["spacing"])]
                    pool.starmap(halve_slab, [((z, previous, previous_shape, path, shape, f),) for z in range(shape[0])])
                previous, previous_shape = path, shape
                nx, ny, nz = level["bricks"]
                offset = kept = 0
                with open(out / f"L{i}.pack.tmp", "wb") as pack:
                    for row in pool.imap(encode_row, [(path, shape, y, z, nx) for z in range(nz) for y in range(ny)], 4):
                        for data in row:
                            index.append((offset, len(data)))
                            pack.write(data)
                            offset += len(data)
                            kept += bool(data)
                sizes.append(offset)
                print(f"L{i}", level["dims"], "bricks", nx * ny * nz, "kept", kept, "MB", round(offset / 1e6, 1), flush=True)
    finally:
        shutil.rmtree(work)
    np.array(index, "<u4").tofile(out / "index.bin.tmp")
    (out / "manifest.json.tmp").write_text(json.dumps({
        "name": "人体皮肤黑色素瘤",
        "dims": [w, h, len(slices)],
        "spacing": SPACING,
        "brick": BRICK, "border": BORDER, "tile": TILE, "grid": GRID,
        "levelCount": len(levels), "packBytes": sizes,
        "credit": "Kurz, Krahl, Brinker (2023), A 3-dimensional histology computer model of malignant melanoma",
        "source": "https://zenodo.org/records/8155124",
        "license": "CC BY 4.0", "licenseUrl": "https://creativecommons.org/licenses/by/4.0/",
        "changes": "重新配准（含弹性形变）、去除背景、统一染色深浅、有损压缩",
    }, ensure_ascii=False, indent=1))
    for name in [*(f"L{i}.pack" for i in range(len(levels))), "index.bin", "manifest.json"]:
        (out / f"{name}.tmp").replace(out / name)


if __name__ == "__main__":
    main(*(Path(a) for a in sys.argv[1:5]))
