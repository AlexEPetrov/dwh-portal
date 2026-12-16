import assert from 'node:assert/strict';
import { test } from 'node:test';
import { orbitDragAzimuth, orbitDragSide } from '../src/modules/catalog/components/atlasOrbit.ts';

const rotate = (x, y, a) => ({ x: x * Math.cos(a) - y * Math.sin(a), y: x * Math.sin(a) + y * Math.cos(a) });
const rad = d => d * Math.PI / 180;

for (const pitch of [0, 30, 66, 86]) {
  test(`drag follows the grabbed edge at pitch ${pitch}°`, () => {
    for (const angle of [-180, -125, -90, -45, 0, 45, 90, 125, 180].map(rad)) {
      for (const depth of [-100, 100]) {
        // A material point initially in front of or behind the rotation pivot.
        const point = rotate(0, depth, -angle);
        const side = orbitDragSide(300 + depth * Math.cos(rad(pitch)), 300);
        for (const dx of [-40, -5, 5, 40]) {
          const before = rotate(point.x, point.y, angle);
          const after = rotate(point.x, point.y, orbitDragAzimuth(angle, dx, side));
          assert.equal(Math.sign(after.x - before.x), Math.sign(dx));
        }
      }
    }
  });
}

test('axis defaults to the front edge and zero dx does not change azimuth', () => {
  assert.equal(orbitDragSide(300, 300), 1);
  assert.equal(orbitDragAzimuth(.7, 0, -1), .7);
  assert.equal(orbitDragAzimuth(.7, 0, 1), .7);
});

test('a continuous gesture keeps its direction after crossing the pivot', () => {
  const side = orbitDragSide(220, 300);
  let angle = .4;
  for (let i = 0; i < 100; i++) angle = orbitDragAzimuth(angle, 5, side);
  assert.ok(Math.abs(angle - 2.4) < 1e-12);
  assert.ok(Math.abs(orbitDragAzimuth(angle, -500, side) - .4) < 1e-12);
});
