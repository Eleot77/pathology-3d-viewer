import { expect, it } from 'vitest';
import { MotionScale } from '../src/gpu/motionScale';

it('转动时 GPU 跟不上就降分辨率，停下恢复，再转沿用上次档位', () => {
  const m = new MotionScale();
  const run = (n: number, moving: boolean, ms: number | null) => {
    let s = 1;
    for (let i = 0; i < n; i++) s = m.update(moving, ms);
    return s;
  };
  expect(run(60, true, 8)).toBe(1);
  expect(run(60, true, 30)).toBe(0.5);
  expect(run(1, false, 30)).toBe(1);
  expect(run(5, true, 30)).toBe(0.5);
  expect(run(60, true, 8)).toBe(0.5);
  expect(run(60, true, 2)).toBe(1);
  expect(run(60, true, null)).toBe(1);
});
