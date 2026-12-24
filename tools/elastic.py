"""弹性配准：在刚性配准的基础上，给每张切片求一个平滑的形变场。

  python tools/elastic.py data/melanoma/slices/cropped_slices.zip data/melanoma/thumbs data/melanoma/align
  python tools/elastic.py --selftest data/melanoma/thumbs

做法：
  1. 分块匹配：测量每张切片的每个小块相对后 1、2 张切片错开多少。
  2. 整体求解：同时求所有切片的形变 u，使下式最小
       Σ |u[k+j] - u[k] - 错位|²  +  SMOOTH·|相邻节点之差|²  +  ANCHOR·|u|²
     第二项让形变平滑；第三项拉住 u，不让它沿厚度方向一路累积。
     于是逐张乱跳的错位被消除，而跨越很多张的缓慢倾斜（可能是真实的组织形状）保留一部分。
     ANCHOR 越大，倾斜保留越多，但乱跳也修得越不干净。
  3. 用新的形变重新取图，再测一次，重复几轮。
"""
import io
import json
import sys
import zipfile
from multiprocessing import Pool
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage as ndi
from scipy import sparse
from scipy.sparse.linalg import cg

import align

Image.MAX_IMAGE_PIXELS = None
SCALE = 4             # 在缩小 4 倍的图上匹配
STRIDE = 24           # 控制节点间距（缩小后的像素），即原图 96 像素
# 每轮：(纹理粗细, 匹配块边长, 搜索半径)。先用血管、细胞巢这类较大的结构，
# 它们在相邻几张里都在；单个细胞每张都不同，太早用会误配。
ROUNDS = ((3.0, 96, 24), (2.0, 80, 14), (1.5, 64, 8), (1.5, 64, 6))
CHECK = (1.5, 60, 14)  # 检验用的参数，与求解各轮不同
SMOOTH = 0.6
WAVELENGTH = 64       # 沿厚度方向，周期长于这么多张的变化视为真实形状
ANCHOR = (2 * np.pi / WAVELENGTH) ** 2
STEPS = (1, 2)        # 与后面第几张切片匹配
WORKERS = 6


def dense(u, shape):
    """节点形变 → 逐像素形变（双线性，与 convert.py 中的网格变换一致）。"""
    y = (np.arange(shape[0]) + 0.5) / STRIDE
    x = (np.arange(shape[1]) + 0.5) / STRIDE
    grid = np.meshgrid(y, x, indexing="ij")
    return np.stack([ndi.map_coordinates(u[..., c], grid, order=1, mode="nearest") for c in range(2)])


def sample(image, m, u, shape):
    """画布上 p 点取原图 M(p + u(p)) 处的值。m 为缩小坐标下的 2×3 矩阵，u 的分量为 (x, y)。"""
    ux, uy = dense(u, shape)
    y, x = np.mgrid[0:shape[0], 0:shape[1]] + 0.5
    x, y = x + ux, y + uy
    sx = m[0, 0] * x + m[0, 1] * y + m[0, 2] - 0.5
    sy = m[1, 0] * x + m[1, 1] * y + m[1, 2] - 0.5
    return ndi.map_coordinates(image, [sy, sx], order=1).astype(np.float32)


def band(content, mask, sigma):
    """只留一定粗细的纹理，去掉噪点和整体明暗。"""
    return (ndi.gaussian_filter(content, sigma) - ndi.gaussian_filter(content, sigma * 8)) * mask


def match(a, b, mask_a, mask_b, nodes, block, radius, sigma):
    """对每个节点，找 b 中与 a 的小块最像的位置。返回 (错位 xy, 置信度)。"""
    half, big = block // 2, block + 2 * radius
    out, weight = np.zeros((len(nodes), 2)), np.zeros(len(nodes))
    ok, ta, tb = [], [], []
    for i, (cy, cx) in enumerate(nodes):
        y0, x0 = cy - half, cx - half
        if y0 < radius or x0 < radius or y0 + block + radius > a.shape[0] or x0 + block + radius > a.shape[1]:
            continue
        s = (slice(y0, y0 + block), slice(x0, x0 + block))
        if mask_a[s].mean() < 0.6 or mask_b[s].mean() < 0.6:
            continue
        ok.append(i)
        ta.append(a[s])
        tb.append(b[y0 - radius:y0 + block + radius, x0 - radius:x0 + block + radius])
    if not ok:
        return out, weight
    ta, tb = np.stack(ta), np.stack(tb)
    ta = ta - ta.mean((1, 2), keepdims=True)
    n = 2 * radius + 1
    size = (big, big)
    fb = np.fft.rfft2(tb, size)
    num = np.fft.irfft2(fb * np.conj(np.fft.rfft2(ta, size)), size)[:, :n, :n]
    box = np.conj(np.fft.rfft2(np.ones((block, block)), size))
    s1 = np.fft.irfft2(fb * box, size)[:, :n, :n]
    s2 = np.fft.irfft2(np.fft.rfft2(tb**2, size) * box, size)[:, :n, :n]
    var = np.maximum(s2 - s1**2 / block**2, 1e-6)
    score = num / np.sqrt(var * np.maximum((ta**2).sum((1, 2)), 1e-6)[:, None, None])
    peak = score.reshape(len(ok), -1).argmax(1)
    py, px = np.unravel_index(peak, (n, n))
    for j, i in enumerate(ok):
        y, x, s = py[j], px[j], score[j]
        if s[y, x] < 0.25 or y in (0, n - 1) or x in (0, n - 1):
            continue
        # 别处还有几乎一样像的位置，说明匹配不可靠
        rest = s.copy()
        near = int(4 * sigma) + 1  # 峰本身的宽度随纹理粗细变化
        rest[max(0, y - near):y + near + 1, max(0, x - near):x + near + 1] = -1
        if rest.max() > 0.85 * s[y, x]:
            continue
        # 抛物线拟合，得到小于一个像素的精度
        def sub(l, c, r):
            return (l - r) / (2 * (l - 2 * c + r) - 1e-12)
        out[i] = x - radius + sub(s[y, x - 1], s[y, x], s[y, x + 1]), y - radius + sub(s[y - 1, x], s[y, x], s[y + 1, x])
        weight[i] = s[y, x] - 0.15
    # 真正的形变是平滑的：与周围匹配的中位数相差太多的视为误配
    good = np.flatnonzero(weight)
    where = np.asarray(nodes, float)
    keep = np.zeros(len(nodes), bool)
    for i in good:
        near = good[np.abs(where[good] - where[i]).max(1) <= 3 * STRIDE]
        if len(near) >= 5:
            keep[i] = np.hypot(*(out[i] - np.median(out[near], 0))) < 4
    weight[~keep] = 0
    return out, weight


def solve(u, pairs):
    """整体最小二乘。pairs: (k, l, 错位, 权重)；离群的匹配逐步降权。"""
    n, gy, gx = u.shape[:3]
    size = n * gy * gx
    ids = np.arange(size).reshape(n, gy, gx)

    def difference(a, b):
        rows = np.arange(a.size)
        return sparse.csr_matrix((np.r_[np.ones(a.size), -np.ones(a.size)], (np.r_[rows, rows], np.r_[a.ravel(), b.ravel()])),
                                 shape=(a.size, size))

    grid = sparse.vstack([difference(ids[:, 1:], ids[:, :-1]), difference(ids[:, :, 1:], ids[:, :, :-1])])
    base = SMOOTH * (grid.T @ grid) + ANCHOR * 0.5 * sparse.identity(size)
    data = sparse.vstack([difference(ids[l], ids[k]) for k, l, _, _ in pairs]).tocsr()
    target = np.concatenate([(d + (u[l] - u[k]).reshape(-1, 2)) for k, l, d, _ in pairs])
    w0 = np.concatenate([w for *_, w in pairs])
    v = u.reshape(-1, 2).copy()
    w = w0
    for limit in (8, 5, 3, 3):
        A = base + data.T @ sparse.diags(w) @ data
        pre = sparse.diags(1 / A.diagonal())
        v = np.stack([cg(A, data.T @ (w * target[:, c]), x0=v[:, c], rtol=1e-5, maxiter=400, M=pre)[0] for c in range(2)], 1)
        r2 = ((data @ v - target) ** 2).sum(1)
        w = w0 / (1 + r2 / limit**2)
    return v.reshape(u.shape)


def _render(job):
    image, mask, m, u, shape, sigmas = job
    k = (sample(mask, m, u, shape) > 0.5).astype(np.float32)
    x = sample(image, m, u, shape)
    return [(band(x, k, s), k) for s in sigmas]


def _match(job):
    return match(*job)


def node_grid(shape):
    gy, gx = shape[0] // STRIDE + 1, shape[1] // STRIDE + 1
    return gy, gx, [(y * STRIDE, x * STRIDE) for y in range(gy) for x in range(gx)]


def displacement(pool, images, step):
    """独立的检验：在与求解不同的位置、用不同大小的块测量错位（µm）。"""
    sigma, block, radius = CHECK
    shape = images[0][0].shape
    nodes = [(y, x) for y in range(STRIDE // 2, shape[0], STRIDE) for x in range(STRIDE // 2, shape[1], STRIDE)]
    jobs = [(images[k][0], images[k + step][0], images[k][1], images[k + step][1], nodes, block, radius, sigma)
            for k in range(len(images) - step)]
    v = np.concatenate([np.hypot(*d[w > 0].T) for d, w in pool.imap(_match, jobs)]) * SCALE
    return {"median": round(float(np.median(v)), 2), "p90": round(float(np.percentile(v, 90)), 2), "matched": len(v)}


def register(pool, images, masks, mats, shape, rounds=ROUNDS):
    gy, gx, nodes = node_grid(shape)
    u = np.zeros((len(images), gy, gx, 2))

    def render(*sigmas):
        jobs = [(i, m, t, f, shape, sigmas) for i, m, t, f in zip(images, masks, mats, u)]
        return list(zip(*pool.imap(_render, jobs)))

    first = None
    for sigma, block, radius in rounds:
        if first is None:
            current, first = render(sigma, CHECK[0])
        else:
            current, = render(sigma)
        index = [(k, k + j) for j in STEPS for k in range(len(images) - j)]
        found = list(pool.imap(_match, [(current[k][0], current[l][0], current[k][1], current[l][1], nodes, block, radius, sigma) for k, l in index]))
        u = solve(u, [(k, l, d, w / (l - k)) for (k, l), (d, w) in zip(index, found)])
    last, = render(CHECK[0])
    return u, first, last


def load(job):
    src, name, thumb = job
    image = Image.open(io.BytesIO(zipfile.ZipFile(src).read(f"cropped_slices/{name}.png"))).convert("RGB").reduce(SCALE)
    x = np.asarray(image).astype(np.float32)
    mask, _ = align.features(np.load(thumb))
    mask = np.asarray(Image.fromarray((mask * 255).astype(np.uint8)).resize(image.size, Image.Resampling.BILINEAR)) / 255
    od = np.clip(-np.log(np.clip(x, 1, 243) / 243).mean(-1), 0, 1.5)
    return (od * (mask > 0.5)).astype(np.float32), mask.astype(np.float32)


def scores(images):
    def ncc(j):
        v = []
        for (a, ma), (b, mb) in zip(images, images[j:]):
            on = ndi.binary_erosion((ma > 0) & (mb > 0), iterations=12)
            if on.sum() > 1000:
                v.append(np.corrcoef(a[on], b[on])[0, 1])
        return round(float(np.mean(v)), 3)
    return {"ncc_1": ncc(1), "ncc_3": ncc(3), "ncc_5": ncc(5)}


def main(src, thumbs, folder):
    path = folder / "transforms.json"
    t = json.loads(path.read_text())
    shape = (t["canvas"][1] // SCALE, t["canvas"][0] // SCALE)
    mats = []
    for s in t["slices"]:
        m = np.array(s["canvasToImage"])
        m[:, 2] /= SCALE
        mats.append(m)
    with Pool(WORKERS) as pool:
        images, masks = zip(*pool.map(load, [(src, s["name"], thumbs / f"{s['name']}.npy") for s in t["slices"]], 1))
        # 只处理组织所在的范围，四周留出搜索余量；起点对齐到控制网格
        corners = []
        for m, k in zip(mats, masks):
            y, x = np.nonzero(k > 0.5)
            corners.append(np.linalg.solve(m[:, :2], np.stack([x, y]) - m[:, 2:]))
        p = np.concatenate(corners, 1)
        full = node_grid(shape)[:2]
        first = np.maximum(p.min(1) // STRIDE - 3, 0).astype(int)
        last = np.minimum(p.max(1) // STRIDE + 4, [full[1] - 1, full[0] - 1]).astype(int)
        shape = tuple(((last - first) * STRIDE)[::-1].tolist())
        mats = [np.column_stack([m[:, :2], m[:, 2] + m[:, :2] @ (first * STRIDE)]) for m in mats]
        u, before, after = register(pool, images, masks, mats, shape)
        report = {}
        for name, x in (("rigid", before), ("elastic", after)):
            report[name] = {"adjacent_um": displacement(pool, x, 1), "three_apart_um": displacement(pool, x, 3), **scores(x)}
    size = np.hypot(u[..., 0], u[..., 1]) * SCALE
    strain = max(np.percentile(np.abs(np.diff(u, axis=a)), 99) for a in (1, 2)) / STRIDE
    report["field"] = {"max_um": round(float(size.max()), 1), "strain_p99": round(float(strain), 4)}
    print(json.dumps(report, indent=1))
    pad = ((0, 0), (first[1], full[0] - first[1] - u.shape[1]), (first[0], full[1] - first[0] - u.shape[2]), (0, 0))
    u = np.pad(u, pad, mode="edge")
    np.savez_compressed(folder / "elastic.npz", field=(u * SCALE).astype(np.float32), stride=STRIDE * SCALE)
    (folder / "elastic.json").write_text(json.dumps(report, indent=1))


def selftest(thumbs):
    """拿一张真实切片复制成一叠，加上已知的缓慢倾斜（真实形状）和逐张乱跳的形变，检查后者被去掉、前者被保留。"""
    rng = np.random.default_rng(1)
    rgb = np.load(sorted(thumbs.glob("*.npy"))[20])
    mask, content = align.features(rgb)
    ys, xs = np.nonzero(mask)
    crop = (slice(ys.min(), ys.min() + 384), slice(xs.min() + 100, xs.min() + 484))
    image = np.pad(content[crop].astype(np.float32), 64)
    mask = np.pad(mask[crop].astype(np.float32), 64)
    shape, n = image.shape, 40
    gy, gx, _ = node_grid(shape)
    slope = 0.4  # 每张向右移 0.4 像素
    jitter = np.stack([rng.normal(0, 2.0, (1, 1, 2)) + ndi.gaussian_filter(rng.normal(0, 1, (gy, gx, 2)), (3, 3, 0)) * 14 for _ in range(n)])
    identity = np.eye(2, 3)
    stack = []
    for k in range(n):
        move = jitter[k] + [slope * (k - n / 2), 0]
        stack.append((sample(image, identity, move, shape), sample(mask, identity, move, shape)))
    with Pool(WORKERS) as pool:
        u, _, _ = register(pool, *zip(*stack), [identity] * n, shape)
    inside = np.array([[mask[min(y * STRIDE, shape[0] - 1), min(x * STRIDE, shape[1] - 1)] > 0 for x in range(gx)] for y in range(gy)])
    total = (u + jitter)[:, inside]  # 修正后剩下的乱跳
    rough = lambda v: float(np.sqrt((np.diff(v, 2, axis=0) ** 2).mean()))
    before, after = rough(jitter[:, inside]), rough(total)
    middle = slice(8, n - 8)
    drift = np.polyfit(np.arange(n)[middle], u[middle][:, inside][..., 0].mean(1), 1)[0]
    kept = 1 + drift / slope
    print(f"逐张乱跳：{before:.2f} → {after:.2f} 像素；缓慢倾斜保留 {kept:.0%}")
    assert after < 0.25 * before and 0.6 < kept < 1.4


if __name__ == "__main__":
    if sys.argv[1] == "--selftest":
        selftest(Path(sys.argv[2]))
    else:
        main(*(Path(a) for a in sys.argv[1:4]))
