import { BORDER, BRICK, BRICK_BYTES, STORED } from './layout';
import { density } from './stain';

export interface DecodeJob { id: number; url: string; offset: number; length: number; tile: number; grid: number }
export interface DecodeResult { id: number; voxels?: Uint8Array<ArrayBuffer>; error?: string }

const scope = self as unknown as {
  onmessage: (e: MessageEvent<DecodeJob>) => void;
  postMessage(message: DecodeResult, transfer: Transferable[]): void;
};

if (STORED !== BRICK + 2 * BORDER) throw new Error('分块参数不一致');
let canvas: OffscreenCanvas | null = null;

/** 按字节范围取一块 JPEG，解码后把 6×6 平铺的切片还原成三维块，并算出 A 通道的组织密度。 */
async function load({ url, offset, length, tile, grid }: DecodeJob): Promise<Uint8Array<ArrayBuffer>> {
  // 必须绕过浏览器缓存：Chrome 会给缓存条目加锁，同一文件的范围请求只能一个一个来，网络延迟一高就极慢。
  const response = await fetch(url, { cache: 'no-store', headers: { Range: `bytes=${offset}-${offset + length - 1}` } });
  // 返回 200 说明服务器不支持按范围读取，会把整个文件发过来，直接报错。
  if (response.status !== 206) throw new Error(`服务器不支持按范围读取（${response.status}）`);
  const bitmap = await createImageBitmap(await response.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const side = tile * grid;
  canvas ??= new OffscreenCanvas(side, side);
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  const sheet = context.getImageData(0, 0, side, side).data;
  const out = new Uint8Array(BRICK_BYTES);
  let o = 0;
  for (let z = 0; z < STORED; z++) {
    const left = (z % grid) * tile, top = Math.floor(z / grid) * tile;
    for (let y = 0; y < STORED; y++) {
      let i = 4 * (left + side * (top + y));
      for (let x = 0; x < STORED; x++, i += 4, o += 4) {
        const r = sheet[i], g = sheet[i + 1], b = sheet[i + 2];
        out[o] = r;
        out[o + 1] = g;
        out[o + 2] = b;
        out[o + 3] = Math.round(density(r / 255, g / 255, b / 255) * 255);
      }
    }
  }
  return out;
}

scope.onmessage = ({ data }) => {
  load(data).then(
    (voxels) => scope.postMessage({ id: data.id, voxels }, [voxels.buffer]),
    (e: unknown) => scope.postMessage({ id: data.id, error: e instanceof Error ? e.message : String(e) }, []),
  );
};
