import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

test('city roads follow the office bounds without occupying a room', async () => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  try {
    const { cityBounds, cityRoads, cityZone, cityHash, visibleWorld } = await vite.ssrLoadModule('/src/office/city.ts');
    const initial = [{ gridX: 0, gridY: 0 }, { gridX: 2, gridY: 1 }];
    const expanded = [...initial, { gridX: -1, gridY: 0 }, { gridX: 2, gridY: -2 },
      { gridX: 3, gridY: 1 }, { gridX: 0, gridY: 3 }];
    assert.deepEqual(cityRoads(cityBounds(initial)), { left: -1, right: 3, top: -1, bottom: 2 });
    const bounds = cityBounds(expanded);
    assert.deepEqual(bounds, { left: -1, right: 3, top: -2, bottom: 3 });
    assert.deepEqual(cityRoads(bounds), { left: -2, right: 4, top: -3, bottom: 4 });
    for (const room of expanded) assert.equal(cityZone(room.gridX, room.gridY, bounds), 'plaza');
    assert.equal(cityZone(-2, -3, bounds), 'intersection');
    assert.equal(cityZone(1, 4, bounds), 'horizontal-road');
    assert.equal(cityZone(4, 1, bounds), 'vertical-road');
    assert.equal(cityZone(10, 10, bounds), 'district');
    assert.notEqual(cityHash(10, 10, 6), cityHash(11, 10, 6));
    const view = visibleWorld({ originX: -2, originY: -3, roomSize: 300, zoom: 0.5,
      offsetX: 10, offsetY: 20, width: 1200, height: 800 });
    assert.equal(view.scale, 150);
    assert.equal(view.shiftX, 318);
    assert.equal(view.shiftY, 478);
  } finally {
    await vite.close();
  }
});

test('vehicles turn, keep distance in a lane, and leave the visible map', async () => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  try {
    const { cityRoute, routePosition, moveTraffic, spawnTraffic } = await vite.ssrLoadModule('/src/office/city.ts');
    const roads = { left: -1, right: 3, top: -1, bottom: 2 };
    const view = { left: -5, right: 7, top: -5, bottom: 6 };
    const straight = cityRoute(roads, view, 'east', 0);
    const turn = cityRoute(roads, view, 'east', 0, { axis: roads.right, heading: 'south' });
    assert.ok(turn.points.length > 3);
    assert.ok(routePosition(turn, turn.total).point.y > view.bottom);
    assert.ok(routePosition(turn, turn.total - 0.1).angle > 0);
    assert.ok(turn.intersections.some(({ x, y }) => x === roads.right + 0.5 && y === roads.bottom + 0.5));
    const trailing = { id: 1, kind: 0, hue: 0, speed: 1, route: straight, traveled: 1 };
    const leading = { id: 2, kind: 1, hue: 0, speed: 1, route: straight, traveled: 1.4 };
    moveTraffic([trailing, leading], 0.08);
    assert.equal(trailing.traveled, 1);
    assert.ok(leading.traveled > 1.4);
    const south = cityRoute(roads, view, 'south', 0);
    const entering = { id: 3, kind: 0, hue: 0, speed: 1, route: straight, traveled: 4.64 };
    const crossing = { id: 4, kind: 0, hue: 0, speed: 1, route: south, traveled: 5.1 };
    moveTraffic([entering, crossing], 0.08);
    assert.equal(entering.traveled, 4.64);
    assert.deepEqual(moveTraffic([{ ...trailing, traveled: straight.total - 0.01 }], 0.08), []);
    const traffic = { cars: [], nextId: 1, spawnIn: 0 };
    assert.equal(spawnTraffic(traffic, roads, view, () => 0.2), true);
    assert.equal(traffic.cars.length, 1);
    assert.ok(traffic.cars[0].speed > 0);
  } finally {
    await vite.close();
  }
});
