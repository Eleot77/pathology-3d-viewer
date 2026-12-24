import type { Level, Vec3 } from './layout';
import { phantomBrick } from './phantom';

export interface PhantomJob { id: number; level: Level; coord: Vec3; base: Vec3; extent: Vec3 }
export interface PhantomResult { id: number; voxels: Uint8Array<ArrayBuffer> | null }

const scope = self as unknown as {
  onmessage: (e: MessageEvent<PhantomJob>) => void;
  postMessage(message: PhantomResult, transfer: Transferable[]): void;
};

scope.onmessage = ({ data }) => {
  const voxels = phantomBrick(data.level, data.coord, data.base, data.extent);
  // 转移所有权而不是复制，主线程零拷贝拿到数据。
  scope.postMessage({ id: data.id, voxels }, voxels ? [voxels.buffer] : []);
};
