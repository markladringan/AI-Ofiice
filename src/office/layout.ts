export type WallLayout = 'auto' | 'none' | 'top-left' | 'top-right' | 'bottom-right' | 'bottom-left' | 'top' | 'right' | 'bottom' | 'left';

export const WALL_LAYOUTS: { value: WallLayout; label: string }[] = [
  { value: 'auto', label: 'Auto connect' },
  { value: 'none', label: 'No walls' },
  { value: 'top-left', label: 'Top + left' },
  { value: 'top-right', label: 'Top + right' },
  { value: 'bottom-right', label: 'Bottom + right' },
  { value: 'bottom-left', label: 'Bottom + left' },
  { value: 'top', label: 'Top only' },
  { value: 'right', label: 'Right only' },
  { value: 'bottom', label: 'Bottom only' },
  { value: 'left', label: 'Left only' },
];

export type OfficeRoom = {
  id: string;
  name: string;
  kind: 'department' | 'pantry' | 'lounge';
  x: number;
  z: number;
  width: number;
  depth: number;
  gridX?: number;
  gridY?: number;
  rotation?: 0 | 90 | 180 | 270;
  wallLayout?: WallLayout;
  desks?: number;
};

export function isManagerRoom(room: OfficeRoom): boolean {
  return room.id === 'manager-office' || (room.kind === 'department' && room.name.toLowerCase() === 'manager');
}

export const DEFAULT_ROOMS: OfficeRoom[] = [
  { id: 'department-1', name: 'Department 1', kind: 'department', x: 0, z: 0, width: 8, depth: 8, desks: 2 },
  { id: 'pantry', name: 'Pantry', kind: 'pantry', x: 0, z: 9, width: 8, depth: 8 },
  { id: 'lounge', name: 'Lounge', kind: 'lounge', x: 14, z: 9, width: 8, depth: 8 },
  { id: 'planning', name: 'Planning', kind: 'department', x: 22, z: 0, width: 8, depth: 8, desks: 1 },
  { id: 'manager-office', name: 'Manager', kind: 'department', x: 8, z: -8, width: 8, depth: 8, desks: 1, gridX: 1, gridY: -1 },
];

export function isStarterLayout(rooms: OfficeRoom[]): boolean {
  return rooms.length === DEFAULT_ROOMS.length && DEFAULT_ROOMS.every((expected) =>
    rooms.some((room) =>
      room.id === expected.id &&
      room.name === expected.name &&
      room.kind === expected.kind &&
      room.x === expected.x &&
      room.z === expected.z &&
      room.width === expected.width &&
      room.depth === expected.depth &&
      room.desks === expected.desks
    )
  );
}

export function makeDepartmentRoom(rooms: OfficeRoom[], name: string): OfficeRoom {
  const departmentRow = rooms.filter((room) => room.kind === 'department');
  const rightmost = departmentRow.reduce<OfficeRoom | undefined>(
    (current, room) => !current || room.x + room.width / 2 > current.x + current.width / 2 ? room : current,
    undefined,
  );
  const width = 8;
  return {
    id: crypto.randomUUID(),
    name,
    kind: 'department',
    x: rightmost ? rightmost.x + rightmost.width / 2 + width / 2 + 1 : 0,
    z: rightmost?.z ?? 0,
    width,
    depth: 8,
    desks: 2,
  };
}

export const STARTER_GRID_COLUMNS = 3;

export function fitOfficeZoom(viewportWidth: number, viewportHeight: number, roomSize: number, columns: number, rows: number): number {
  return Math.max(0.1, Math.min(1,
    (viewportWidth - 32) / (columns * roomSize),
    (viewportHeight - 32) / (rows * roomSize)));
}

export function gridRooms(rooms: OfficeRoom[]): OfficeRoom[] {
  const occupied = new Set<string>();
  return rooms.map((room) => {
    let { gridX, gridY } = room;
    if (!Number.isInteger(gridX) || !Number.isInteger(gridY) || occupied.has(`${gridX}:${gridY}`)) {
      let index = 0;
      while (occupied.has(`${index % STARTER_GRID_COLUMNS}:${Math.floor(index / STARTER_GRID_COLUMNS)}`)) index++;
      gridX = index % STARTER_GRID_COLUMNS;
      gridY = Math.floor(index / STARTER_GRID_COLUMNS);
    }
    occupied.add(`${gridX}:${gridY}`);
    return { ...room, width: 8, depth: 8, gridX, gridY };
  });
}

export function nextGridCell(rooms: OfficeRoom[], columns = STARTER_GRID_COLUMNS): { gridX: number; gridY: number } {
  const occupied = new Set(gridRooms(rooms).map((room) => `${room.gridX}:${room.gridY}`));
  let index = 0;
  while (occupied.has(`${index % columns}:${Math.floor(index / columns)}`)) index++;
  return { gridX: index % columns, gridY: Math.floor(index / columns) };
}

export function roomWallLayout(room: OfficeRoom): WallLayout {
  if (room.wallLayout) return room.wallLayout;
  if (room.rotation) return (['top-left', 'top-right', 'bottom-right', 'bottom-left'] as const)[room.rotation / 90] ?? 'auto';
  return 'auto';
}

export function hasAutoSideDoor(left: OfficeRoom, right: OfficeRoom): boolean {
  const rightLayout = roomWallLayout(right);
  return roomWallLayout(left) === 'auto' && rightLayout !== 'none' && !rightLayout.includes('left');
}
