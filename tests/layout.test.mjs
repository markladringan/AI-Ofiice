import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

test('room layout keeps expanded grid positions and connected side doors', async () => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  try {
    const { DEFAULT_ROOMS, gridRooms, nextGridCell, hasAutoSideDoor, fitOfficeZoom } = await vite.ssrLoadModule('/src/office/layout.ts');
    const rooms = gridRooms([
      ...DEFAULT_ROOMS,
      { ...DEFAULT_ROOMS[0], id: 'west', gridX: -1, gridY: 0 },
      { ...DEFAULT_ROOMS[0], id: 'east', gridX: 5, gridY: 2 },
    ]);
    assert.deepEqual(rooms.slice(-2).map(({ gridX, gridY }) => [gridX, gridY]), [[-1, 0], [5, 2]]);
    assert.deepEqual(nextGridCell(rooms, 4), { gridX: 3, gridY: 0 });
    assert.equal(hasAutoSideDoor(rooms[0], rooms[1]), true);
    assert.equal(hasAutoSideDoor(rooms[0], { ...rooms[1], wallLayout: 'none' }), false);
    assert.equal(hasAutoSideDoor(rooms[0], { ...rooms[1], wallLayout: 'top-left' }), false);
    const fullHeight = fitOfficeZoom(1000, 900, 300, 3, 3);
    const shortHeight = fitOfficeZoom(1000, 400, 300, 3, 3);
    assert.ok(shortHeight < fullHeight);
    assert.ok(900 * shortHeight <= 400 - 32);
    assert.equal(fitOfficeZoom(1000, 90, 300, 3, 3), 0.1);
  } finally {
    await vite.close();
  }
});

test('only the manager can enter the manager office or cross it between rooms', async () => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  try {
    const { accessibleRooms, roomPath } = await vite.ssrLoadModule('/src/office/wandering.ts');
    const room = (id, gridX) => ({ id, name: id, kind: 'department', x: 0, z: 0,
      width: 8, depth: 8, gridX, gridY: 0 });
    const rooms = [room('Dev', 0), room('manager-office', 1), room('QA', 2)];
    const visitor = { id: 'senior-dev', name: 'Senior Dev', departmentId: 'Dev', role: 'senior' };
    const manager = { id: 'office-manager', name: 'Manager', departmentId: 'manager-office', isManager: true };
    assert.deepEqual(accessibleRooms(rooms, visitor).map(({ id }) => id), ['Dev', 'QA']);
    assert.equal(roomPath(accessibleRooms(rooms, visitor), 'Dev', 'manager-office'), null);
    assert.equal(roomPath(accessibleRooms(rooms, visitor), 'Dev', 'QA'), null);
    assert.deepEqual(roomPath(accessibleRooms(rooms, manager), 'Dev', 'QA')?.map(({ id }) => id), ['Dev', 'manager-office', 'QA']);
  } finally {
    await vite.close();
  }
});
