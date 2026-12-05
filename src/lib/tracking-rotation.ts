import type { Point, RawHand } from "../types";

export type RecoveryRotation = 90 | 180 | 270;

/** Restore predictions to the original, unmirrored camera coordinate frame. */
export function restoreRotatedHand(hand: RawHand, angle: RecoveryRotation, originalAspect = 1): RawHand {
  const imagePoint = (p: Point): Point => {
    if (angle === 90) return { x: p.y, y: 1 - p.x, z: p.z / originalAspect };
    if (angle === 180) return { x: 1 - p.x, y: 1 - p.y, z: p.z };
    return { x: 1 - p.y, y: p.x, z: p.z / originalAspect };
  };
  const worldPoint = (p: Point): Point => {
    if (angle === 90) return { x: p.y, y: -p.x, z: p.z };
    if (angle === 180) return { x: -p.x, y: -p.y, z: p.z };
    return { x: -p.y, y: p.x, z: p.z };
  };
  // Landmark Z uses image width as its scale, so quarter-turns also restore
  // that scale for non-square frames. World Z does not change under image roll.
  return { ...hand, landmarks: hand.landmarks.map(imagePoint), world: hand.world.map(worldPoint) };
}
