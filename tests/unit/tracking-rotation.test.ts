import { describe, expect, it } from "vitest";
import { fixtureHand } from "../../src/lib/fixtures";
import { extractHand, quaternionDistance } from "../../src/lib/geometry";
import { restoreRotatedHand, type RecoveryRotation } from "../../src/lib/tracking-rotation";
import type { Point, RawHand } from "../../src/types";

describe("rotated detector recovery preserves original camera orientation", () => {
  for (const angle of [90, 180, 270] as RecoveryRotation[]) {
    it(`restores landmarks, world joints and orientation after a ${angle} degree detector rotation`, () => {
      const base = fixtureHand(27), aspect = 16 / 9;
      const rotateImage = (p: Point) => angle === 90 ? { x: 1 - p.y, y: p.x, z: p.z * aspect }
        : angle === 180 ? { x: 1 - p.x, y: 1 - p.y, z: p.z } : { x: p.y, y: 1 - p.x, z: p.z * aspect };
      const rotateWorld = (p: Point) => angle === 90 ? { x: -p.y, y: p.x, z: p.z }
        : angle === 180 ? { x: -p.x, y: -p.y, z: p.z } : { x: p.y, y: -p.x, z: p.z };
      const rotated: RawHand = { ...base, landmarks: base.landmarks.map(rotateImage), world: base.world.map(rotateWorld) };
      const restored = restoreRotatedHand(rotated, angle, aspect);
      expect(restored.side).toBe(base.side); expect(restored.score).toBe(base.score);
      for (let i = 0; i < 21; i++) for (const axis of ["x", "y", "z"] as const) {
        expect(restored.landmarks[i][axis]).toBeCloseTo(base.landmarks[i][axis], 10);
        expect(restored.world[i][axis]).toBeCloseTo(base.world[i][axis], 10);
      }
      const expected = extractHand(base, aspect)!, actual = extractHand(restored, aspect)!;
      expect(quaternionDistance(expected.quaternion, actual.quaternion)).toBeLessThan(1e-6);
      actual.curls.forEach((curl, i) => expect(curl).toBeCloseTo(expected.curls[i], 10));
      actual.shape.forEach((value, i) => expect(value).toBeCloseTo(expected.shape[i], 10));
    });
  }
});
