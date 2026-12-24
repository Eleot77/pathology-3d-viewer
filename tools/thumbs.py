"""解码原始切片并缩小 8 倍，供配准使用。

  python tools/thumbs.py data/melanoma/slices/cropped_slices.zip data/melanoma/thumbs
"""
import io
import sys
import zipfile
from multiprocessing import Pool
from pathlib import Path

import numpy as np
from PIL import Image

from align import SCALE

Image.MAX_IMAGE_PIXELS = None


def reduce_slice(job):
    src, name, out = job
    image = Image.open(io.BytesIO(zipfile.ZipFile(src).read(name))).convert("RGB")
    np.save(out / f"{Path(name).stem}.npy", np.asarray(image.reduce(SCALE)))


if __name__ == "__main__":
    src, out = Path(sys.argv[1]), Path(sys.argv[2])
    out.mkdir(parents=True, exist_ok=True)
    names = [n for n in zipfile.ZipFile(src).namelist() if n.endswith(".png")]
    with Pool(6) as pool:
        pool.map(reduce_slice, [(src, n, out) for n in names], 1)
