/** A horizontal turntable drag moves the grabbed side, not the camera.
 * The projected X derivative of a ground-plane point is minus its rotated Y.
 * Therefore the front (lower) and rear (upper) halves need opposite signs.
 * Capture the side once per gesture so crossing the midline cannot reverse
 * the controls. Exactly on the axis use the front edge as the reference. */
export type OrbitDragSide = 1 | -1;

export const orbitDragSide = (pointerY: number, pivotY: number): OrbitDragSide =>
    pointerY < pivotY ? -1 : 1;

export const orbitDragAzimuth = (angle: number, dx: number, side: OrbitDragSide): number =>
    angle - side * dx * .004;
