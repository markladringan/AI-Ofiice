import { isManagerRoom, roomWallLayout } from './layout';
import type { OfficeRoom } from './layout';
import type { OfficeAgent } from './scene-types';

export type RoomSpot = { roomId: string; x: number; y: number };

const WALK_UNITS_PER_SECOND = 40;

export function accessibleRooms(rooms: OfficeRoom[], agent: OfficeAgent): OfficeRoom[] {
  return agent.isManager ? rooms : rooms.filter((room) => !isManagerRoom(room));
}

export function spotDelta(rooms: OfficeRoom[], from: RoomSpot, to: RoomSpot): { dx: number; dy: number } {
  const first = rooms.find((room) => room.id === from.roomId);
  const last = rooms.find((room) => room.id === to.roomId);
  return {
    dx: ((last?.gridX ?? 0) - (first?.gridX ?? 0)) * 100 + to.x - from.x,
    dy: ((last?.gridY ?? 0) - (first?.gridY ?? 0)) * 100 + to.y - from.y,
  };
}

export function walkingDuration(rooms: OfficeRoom[], from: RoomSpot, to: RoomSpot): number {
  const { dx, dy } = spotDelta(rooms, from, to);
  return Math.max(50, Math.hypot(dx, dy) * 1000 / WALK_UNITS_PER_SECOND);
}

type Side = 'top' | 'right' | 'bottom' | 'left';

function hasSolidWall(room: OfficeRoom, side: Side): boolean {
  const layout = roomWallLayout(room);
  return layout !== 'auto' && layout.includes(side);
}

function openNeighbors(room: OfficeRoom, rooms: OfficeRoom[]): OfficeRoom[] {
  const x = room.gridX ?? 0;
  const y = room.gridY ?? 0;
  return rooms.filter((other) => {
    const dx = (other.gridX ?? 0) - x;
    const dy = (other.gridY ?? 0) - y;
    if (dx === 1 && dy === 0) return !hasSolidWall(room, 'right') && !hasSolidWall(other, 'left');
    if (dx === -1 && dy === 0) return !hasSolidWall(room, 'left') && !hasSolidWall(other, 'right');
    if (dy === 1 && dx === 0) return !hasSolidWall(room, 'bottom') && !hasSolidWall(other, 'top');
    if (dy === -1 && dx === 0) return !hasSolidWall(room, 'top') && !hasSolidWall(other, 'bottom');
    return false;
  });
}

export function roomPath(rooms: OfficeRoom[], fromId: string, toId: string): OfficeRoom[] | null {
  const start = rooms.find((room) => room.id === fromId);
  if (!start) return null;
  const queue: OfficeRoom[][] = [[start]];
  const seen = new Set([start.id]);
  for (let index = 0; index < queue.length; index++) {
    const path = queue[index];
    const current = path[path.length - 1];
    if (current.id === toId) return path;
    for (const neighbor of openNeighbors(current, rooms)) {
      if (seen.has(neighbor.id)) continue;
      seen.add(neighbor.id);
      queue.push([...path, neighbor]);
    }
  }
  return null;
}

export function walkRoute(rooms: OfficeRoom[], from: RoomSpot, to: RoomSpot): RoomSpot[] | null {
  const path = roomPath(rooms, from.roomId, to.roomId);
  if (!path) return null;
  const steps: RoomSpot[] = [];
  for (let index = 0; index < path.length - 1; index++) {
    const current = path[index];
    const next = path[index + 1];
    const dx = (next.gridX ?? 0) - (current.gridX ?? 0);
    const dy = (next.gridY ?? 0) - (current.gridY ?? 0);
    if (dx === 1) steps.push({ roomId: current.id, x: 94, y: 70 }, { roomId: next.id, x: 6, y: 70 });
    else if (dx === -1) steps.push({ roomId: current.id, x: 6, y: 70 }, { roomId: next.id, x: 94, y: 70 });
    else if (dy === 1) steps.push({ roomId: current.id, x: 50, y: 94 }, { roomId: next.id, x: 50, y: 6 });
    else steps.push({ roomId: current.id, x: 50, y: 6 }, { roomId: next.id, x: 50, y: 94 });
  }
  steps.push(to);
  return steps;
}
