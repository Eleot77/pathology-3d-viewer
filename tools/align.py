"""连续切片的刚性配准（平移 + 旋转）。

输入为缩小 8 倍的切片，输出每张切片的“画布坐标 → 原图坐标”变换。
从中间一张向两端逐张处理，每张同时参考已对齐的前几张，减少误差累积。

  python tools/align.py data/melanoma/thumbs data/melanoma/align
"""
import json
import sys
from multiprocessing import Pool
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage as ndi

SCALE = 8          # 输入缩小倍数
PAD = 120          # 画布四周留白（缩小后的像素）
REFERENCES = 3     # 每张参考前几张


def features(rgb):
    """返回 (组织掩膜, 内容图)。内容图为平均光密度，背景为 0。"""
    x = rgb.astype(np.float32)
    od = -np.log(np.clip(x, 1, 243) / 243)
    # 灰尘和玻片边缘是灰黑色，组织是粉紫色：绿色吸收明显多于红色。
    stained = ndi.gaussian_filter(od[..., 1] - od[..., 0], 1.5) > 0.05
    labels, n = ndi.label(ndi.binary_closing(np.pad(stained, 8), iterations=5)[8:-8, 8:-8])
    if n == 0:
        raise ValueError("没有找到组织")
    keep = labels == 1 + np.argmax(ndi.sum_labels(np.ones_like(labels), labels, range(1, n + 1)))
    mask = ndi.binary_fill_holes(keep)
    return mask.astype(np.float32), np.clip(od.mean(-1), 0, 1.5) * mask


def matrix(p, center):
    """参数 (角度, x, y)：画布中心对应原图的 (x, y)。返回 2×3 的 画布→原图。"""
    c, s = np.cos(p[0]), np.sin(p[0])
    r = np.array([[c, -s], [s, c]])
    return np.column_stack([r, np.array(p[1:]) - r @ center])


def warp(image, m, shape, order=1):
    (a, b, tx), (c, d, ty) = m
    # ndimage 用 (y, x) 下标，像素中心在 +0.5 处。
    a2 = np.array([[d, c], [b, a]])
    offset = np.array([ty, tx]) + a2 @ [0.5, 0.5] - 0.5
    return ndi.affine_transform(image, a2, offset, output_shape=shape, order=order)


def moments(mask):
    """质心和主轴方向，用于只看轮廓的初始摆放。"""
    y, x = np.nonzero(mask > 0.5)
    c = np.array([x.mean() + 0.5, y.mean() + 0.5])
    w, v = np.linalg.eigh(np.cov(np.stack([x, y])))
    ax = v[:, 1] * np.sign(v[0, 1])
    return c, np.arctan2(ax[1], ax[0])


def refine(fixed, moving, p, center, sigmas, steps=40):
    """Gauss–Newton：反复求一小步平移和旋转，使两图差异最小。先模糊后清晰，避免落入局部最优。"""
    p = np.array(p, float)
    h, w = fixed.shape
    X, Y = np.meshgrid(np.arange(w) + 0.5 - center[0], np.arange(h) + 0.5 - center[1])
    for sigma in sigmas:
        f = ndi.gaussian_filter(fixed, sigma)
        m = ndi.gaussian_filter(moving, sigma)
        gy, gx = np.gradient(m)
        best, best_p = np.inf, p.copy()
        for _ in range(steps):
            t = matrix(p, center)
            mw = warp(m, t, f.shape)
            on = (f > 0.02) | (mw > 0.02)
            a, b = mw[on], f[on]
            # 染色深浅不同，先用增益和偏移抵消亮度差
            gain = np.cov(a, b)[0, 1] / max(a.var(), 1e-6)
            gain = np.clip(gain, 0.3, 3)
            res = b - b.mean() - gain * (a - a.mean())
            err = float((res**2).mean() / max(b.var(), 1e-6))
            if err < best - 1e-7:
                best, best_p = err, p.copy()
            Gx, Gy = gain * warp(gx, t, f.shape)[on], gain * warp(gy, t, f.shape)[on]
            c, s = np.cos(p[0]), np.sin(p[0])
            x, y = X[on], Y[on]
            J = np.stack([Gx * (-s * x - c * y) + Gy * (c * x - s * y), Gx, Gy], 1)
            J -= J.mean(0)
            step = np.linalg.lstsq(J.T @ J, J.T @ res, rcond=None)[0]
            step = np.clip(step, [-0.05, -8, -8], [0.05, 8, 8])
            p += step
            if abs(step[0]) < 1e-5 and np.abs(step[1:]).max() < 0.01:
                break
        p = best_p
    return p


def ncc(a, b, ma, mb):
    on = (ma > 0.5) & (mb > 0.5)
    if on.sum() < 100:
        return 0.0
    return float(np.corrcoef(a[on], b[on])[0, 1])


def quality(content, masks):
    """内部重合度：只在两片共有的组织内部比较纹理，轮廓不参与。"""
    n = len(content)
    detail = [ndi.gaussian_filter(c, 1) - ndi.gaussian_filter(c, 12) for c in content]
    inner = [ndi.binary_erosion(m > 0.5, iterations=6).astype(np.float32) for m in masks]
    dice = [2 * np.minimum(masks[i], masks[i + 1]).sum() / (masks[i].sum() + masks[i + 1].sum()) for i in range(n - 1)]
    return {
        "outline_dice": float(np.mean(dice)),
        "inner_ncc_adjacent": float(np.mean([ncc(detail[i], detail[i + 1], inner[i], inner[i + 1]) for i in range(n - 1)])),
        "inner_ncc_3_apart": float(np.mean([ncc(detail[i], detail[i + 3], inner[i], inner[i + 3]) for i in range(n - 3)])),
        "worst_adjacent": sorted((round(ncc(detail[i], detail[i + 1], inner[i], inner[i + 1]), 3), i) for i in range(n - 1))[:4],
    }


def arm(images, starts, center, shape, sigmas):
    """从 images[0] 开始依次向后配准，返回其余各张的参数。"""
    done = [warp(images[0], matrix(starts[0], center), shape)]
    params = []
    for image, start in zip(images[1:], starts[1:]):
        refs = done[-REFERENCES:][::-1]
        weights = 0.5 ** np.arange(len(refs))
        fixed = np.tensordot(weights / weights.sum(), np.stack(refs), 1)
        params.append(refine(fixed, image, start, center, sigmas))
        done.append(warp(image, matrix(params[-1], center), shape))
    return params


def chain(pool, images, starts, center, shape, sigmas):
    """从中间向两端配准，两端互不依赖，可以同时算。images 决定按轮廓还是按内容对齐。"""
    mid = len(images) // 2
    up, down = pool.starmap(arm, [
        (images[mid::-1], starts[mid::-1], center, shape, sigmas),
        (images[mid:], starts[mid:], center, shape, sigmas),
    ])
    return up[::-1] + [np.array(starts[mid], float)] + down


def main(src, out):
    out.mkdir(parents=True, exist_ok=True)
    files = sorted(src.glob("*.npy"))
    rgb = [np.load(f) for f in files]
    masks, content = zip(*(features(x) for x in rgb))
    shape = (max(x.shape[0] for x in rgb) + 2 * PAD, max(x.shape[1] for x in rgb) + 2 * PAD)
    center = np.array([shape[1] / 2, shape[0] / 2])

    stacked = [np.array([0.0, x.shape[1] / 2, x.shape[0] / 2]) for x in rgb]
    ms = [moments(m) for m in masks]
    middle_angle = ms[len(ms) // 2][1]
    placed = [np.array([a - middle_angle, *c]) for c, a in ms]
    with Pool(2) as pool:
        outline = chain(pool, masks, placed, center, shape, (6, 3))
        inner = chain(pool, content, outline, center, shape, (8, 4, 2, 1))

    report = {}
    for name, params in (("none", stacked), ("outline", outline), ("content", inner)):
        mats = [matrix(p, center) for p in params]
        report[name] = quality([warp(c, m, shape) for c, m in zip(content, mats)],
                               [warp(k, m, shape) for k, m in zip(masks, mats)])
        colour = np.stack([np.stack([255 - warp(255.0 - x[..., k], m, shape) for k in range(3)], -1)
                           for x, m in zip(rgb, mats)]).clip(0, 255).astype(np.uint8)
        np.save(out / f"stack_{name}.npy", colour)
    print(json.dumps(report, indent=1))
    (out / "transforms.json").write_text(json.dumps({
        "scale": SCALE, "canvas": [shape[1] * SCALE, shape[0] * SCALE], "quality": report,
        "slices": [{"name": f.stem, "canvasToImage": (np.column_stack([m[:, :2], m[:, 2] * SCALE])).tolist()}
                   for f, m in zip(files, (matrix(p, center) for p in inner))],
    }, indent=1))


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]))
