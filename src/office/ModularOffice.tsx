import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react';
import { STARTER_GRID_COLUMNS, fitOfficeZoom, gridRooms, hasAutoSideDoor, isManagerRoom, roomWallLayout } from './layout';
import type { OfficeRoom, WallLayout } from './layout';
import type { OfficeAgent, OfficeSceneProps } from './scene-types';
import { agentPoseStyle } from './sprites';
import type { AgentDirection, SeatedStyle } from './sprites';
import { accessibleRooms, roomPath, spotDelta, walkRoute, walkingDuration } from './wandering';
import type { RoomSpot } from './wandering';
import { CityEnvironment } from './CityEnvironment';
import type { CityEnvironmentHandle } from './CityEnvironment';
import './ModularOffice.css';

const art = {
  department: '/rooms/office-furniture.png',
  manager: '/rooms/manager-furniture-facing-manager.png',
  planning: '/rooms/planning-furniture.png',
  pantry: '/rooms/pantry-furniture.png',
  lounge: '/rooms/lounge-furniture.png',
};
// Each seat has its own art layer so only chair pixels can pass in front of an agent.
const chairLayers = {
  manager: [{ part: 'desk-front', seat: 0 }],
  department: [
    { part: 'top-left', seat: 0 }, { part: 'top-right', seat: 1 }, { part: 'front-desk', seat: 2 },
  ],
  planning: [
    { part: 'meeting-left', seat: 0 }, { part: 'meeting-center', seat: 1 }, { part: 'meeting-right', seat: 2 },
    { part: 'rear-left', seat: 3 }, { part: 'rear-center', seat: 4 }, { part: 'rear-right', seat: 5 },
  ],
  pantry: [{ part: 'left-chair', seat: 0 }, { part: 'right-chair', seat: 1 }],
  lounge: [
    { part: 'sofa-left', seat: 0 }, { part: 'sofa-right', seat: 1 },
    { part: 'left-chair', seat: 2 }, { part: 'right-chair', seat: 3 },
  ],
};
const bottomWallArt = '/rooms/blue-bottom-wall.png';
const NEW_ROOM_DRAG = 'application/x-happy-office-new-room';
const MOVE_ROOM_DRAG = 'application/x-happy-office-move-room';
const IDLE_TICK_MS = 1600;
const LOUNGE_PAUSE_TICKS = 8;
type Seat = { x: number; y: number; facing: AgentDirection; approach: { x: number; y: number } };
type AgentPlacement = { spot: RoomSpot; seatIndex: number | null; facing: AgentDirection };
const WORK_SEATS: Seat[] = [
  { x: 36, y: 55, facing: 'up', approach: { x: 36, y: 68 } },
  { x: 72, y: 55, facing: 'up', approach: { x: 72, y: 68 } },
  { x: 52, y: 77, facing: 'up', approach: { x: 52, y: 87 } },
];
const MANAGER_SEATS: Seat[] = [
  { x: 50, y: 47, facing: 'down', approach: { x: 50, y: 39 } },
];
const PLANNING_SEATS: Seat[] = [
  { x: 38, y: 73, facing: 'up', approach: { x: 38, y: 84 } },
  { x: 52, y: 73, facing: 'up', approach: { x: 52, y: 84 } },
  { x: 66, y: 73, facing: 'up', approach: { x: 66, y: 84 } },
  { x: 38, y: 62, facing: 'down', approach: { x: 38, y: 49 } },
  { x: 52, y: 62, facing: 'down', approach: { x: 52, y: 49 } },
  { x: 66, y: 62, facing: 'down', approach: { x: 66, y: 49 } },
];
const PANTRY_SEATS: Seat[] = [
  { x: 41, y: 74, facing: 'right', approach: { x: 31, y: 78 } },
  { x: 61, y: 74, facing: 'left', approach: { x: 71, y: 78 } },
];
const LOUNGE_SEATS: Seat[] = [
  { x: 44, y: 54, facing: 'down', approach: { x: 34, y: 58 } },
  { x: 62, y: 54, facing: 'down', approach: { x: 70, y: 58 } },
  { x: 30, y: 64, facing: 'right', approach: { x: 37, y: 73 } },
  { x: 74, y: 64, facing: 'left', approach: { x: 67, y: 73 } },
];
type IdleActivity = 'standing' | 'sitting' | 'walking' | 'coffee' | 'relaxing' | 'chatting';
type WanderState = {
  spot: RoomSpot;
  route: RoomSpot[];
  activity: IdleActivity;
  endActivity: IdleActivity;
  endFacing: AgentDirection;
  nextAt: number;
  moveDuration: number;
  arrivalPause: number;
  pause: number;
  visits: number;
  targetRoomId: string;
  seatIndex: number | null;
  settling: boolean;
  partnerId?: string;
  facing: AgentDirection;
};

function idleAgent(agent: OfficeAgent): boolean {
  return agent.status === 'idle' || agent.status === 'done' || agent.status === 'blocked';
}

function seatOffset(room: OfficeRoom, rooms: OfficeRoom[]): number {
  const firstRow = Math.min(...rooms.map((item) => item.gridY ?? 0));
  return room.gridY === firstRow && roomWallLayout(room) !== 'none' ? 0 : -5;
}

function homePlacement(agent: OfficeAgent, index: number, agents: OfficeAgent[], rooms: OfficeRoom[]): AgentPlacement | null {
  const assignedRoom = rooms.find((item) => item.id === agent.departmentId);
  const room = assignedRoom && isManagerRoom(assignedRoom) && !agent.isManager
    ? rooms.find((item) => item.kind === 'lounge') : assignedRoom;
  if (!room) return null;
  const place = agents.slice(0, index).filter((item) => item.departmentId === agent.departmentId).length;
  const seats = roomSeats(room, rooms);
  const seat = seats[place];
  if (seat) return { spot: { roomId: room.id, x: seat.x, y: seat.y }, seatIndex: place, facing: seat.facing };
  return { spot: { roomId: room.id, x: 26 + place % 3 * 23, y: 86 }, seatIndex: null, facing: 'down' };
}

function roomSeats(room: OfficeRoom, rooms: OfficeRoom[]) {
  const seats = room.kind === 'pantry' ? PANTRY_SEATS : room.kind === 'lounge' ? LOUNGE_SEATS
    : isManagerRoom(room) ? MANAGER_SEATS : room.name.toLowerCase() === 'planning' ? PLANNING_SEATS : WORK_SEATS;
  const offset = seatOffset(room, rooms);
  return seats.map((seat) => ({ ...seat, y: seat.y + offset,
    approach: { x: seat.approach.x, y: seat.approach.y + offset } }));
}

function routeToSeat(rooms: OfficeRoom[], from: RoomSpot, room: OfficeRoom, seat: Seat, agent: OfficeAgent): RoomSpot[] | null {
  const approach: RoomSpot = { roomId: room.id, x: seat.approach.x, y: seat.approach.y };
  const planningBackSeat = (room.name.toLowerCase() === 'planning' || isManagerRoom(room)) && seat.facing === 'down';
  const side: RoomSpot = { roomId: room.id, x: seat.x <= 52 ? 18 : 82, y: 84 };
  const route = walkRoute(accessibleRooms(rooms, agent), from, planningBackSeat ? side : approach);
  return route && [...route,
    ...(planningBackSeat ? [{ ...side, y: 49 }, approach] : []),
    { roomId: room.id, x: seat.x, y: seat.y }];
}

function initialWander(home: AgentPlacement, index: number): WanderState {
  const activity = home.seatIndex === null ? 'standing' : 'sitting';
  return { spot: home.spot, route: [], activity, endActivity: activity, endFacing: home.facing,
    nextAt: performance.now() + IDLE_TICK_MS, moveDuration: 0, arrivalPause: 3,
    pause: index === 0 ? 0 : 2, visits: 0, targetRoomId: home.spot.roomId,
    seatIndex: home.seatIndex, settling: false, facing: home.facing };
}

function directionBetween(from: RoomSpot, to: RoomSpot, rooms: OfficeRoom[]): AgentDirection {
  const { dx, dy } = spotDelta(rooms, from, to);
  return Math.abs(dx) > Math.abs(dy) ? dx >= 0 ? 'right' : 'left' : dy >= 0 ? 'down' : 'up';
}

function reservedSeats(room: OfficeRoom, agentId: string, agents: OfficeAgent[],
  wanderers: Record<string, WanderState>, rooms: OfficeRoom[]): Set<number> {
  const reserved = new Set(Object.entries(wanderers)
    .filter(([id, state]) => id !== agentId && state.targetRoomId === room.id && state.seatIndex !== null)
    .map(([, state]) => state.seatIndex as number));
  agents.forEach((other, index) => {
    if (!idleAgent(other) && other.id !== agentId && other.departmentId === room.id) {
      const home = homePlacement(other, index, agents, rooms);
      if (home?.seatIndex !== null && home?.seatIndex !== undefined) reserved.add(home.seatIndex);
    }
  });
  return reserved;
}

function availableSofaSeat(room: OfficeRoom, from: RoomSpot, reserved: Set<number>, rooms: OfficeRoom[]): number | null {
  const seats = roomSeats(room, rooms);
  return [0, 1].filter((seat) => !reserved.has(seat))
    .sort((a, b) => {
      const first = spotDelta(rooms, from, { roomId: room.id, x: seats[a].x, y: seats[a].y });
      const second = spotDelta(rooms, from, { roomId: room.id, x: seats[b].x, y: seats[b].y });
      return Math.hypot(first.dx, first.dy) - Math.hypot(second.dx, second.dy);
    })[0] ?? null;
}

function activityAt(room: OfficeRoom): IdleActivity {
  return room.kind === 'pantry' ? 'coffee' : room.kind === 'lounge' ? 'relaxing' : 'sitting';
}

function foregroundType(room: OfficeRoom): keyof typeof chairLayers | null {
  if (room.kind === 'lounge') return 'lounge';
  if (room.kind === 'pantry') return 'pantry';
  if (room.kind !== 'department') return null;
  if (isManagerRoom(room)) return 'manager';
  return room.id === 'planning' || room.name.toLowerCase() === 'planning' ? 'planning' : 'department';
}

function planVisit(agent: OfficeAgent, index: number, state: WanderState,
  agents: OfficeAgent[], rooms: OfficeRoom[], wanderers: Record<string, WanderState>): WanderState {
  const currentRoom = rooms.find((room) => room.id === state.spot.roomId);
  if (currentRoom?.kind === 'lounge' && state.seatIndex !== null && state.seatIndex >= 2 && state.arrivalPause < 12) {
    const seatIndex = availableSofaSeat(currentRoom, state.spot,
      reservedSeats(currentRoom, agent.id, agents, wanderers, rooms), rooms);
    if (seatIndex !== null) {
      const seat = roomSeats(currentRoom, rooms)[seatIndex];
      const route = routeToSeat(rooms, state.spot, currentRoom, seat, agent);
      if (route) return { ...state, route, activity: 'walking', endActivity: 'relaxing', endFacing: seat.facing,
        arrivalPause: LOUNGE_PAUSE_TICKS, pause: 0, visits: state.visits + 1, targetRoomId: currentRoom.id, seatIndex,
        settling: false, partnerId: undefined, facing: directionBetween(state.spot, route[0], rooms) };
    }
  }
  const travelRooms = accessibleRooms(rooms, agent);
  const reachable = travelRooms.filter((room) => room.id !== state.spot.roomId && roomPath(travelRooms, state.spot.roomId, room.id));
  const preferredKind = (['pantry', 'lounge', 'department'] as const)[(index + state.visits) % 3];
  const preferred = reachable.filter((room) => room.kind === preferredKind);
  const others = reachable.filter((room) => room.kind !== preferredKind);
  const rotate = (list: OfficeRoom[]) => list.map((_, offset) => list[(offset + index + state.visits) % list.length]);
  for (const target of [...rotate(preferred), ...rotate(others)]) {
    const seats = roomSeats(target, rooms);
    const reserved = reservedSeats(target, agent.id, agents, wanderers, rooms);
    const sofaSeat = target.kind === 'lounge' ? availableSofaSeat(target, state.spot, reserved, rooms) : null;
    const chosenSeat = seats.findIndex((_, offset) => !reserved.has((offset + index) % seats.length));
    if (chosenSeat < 0) continue;
    const seatIndex = sofaSeat ?? (chosenSeat + index) % seats.length;
    const seat = seats[seatIndex];
    const route = routeToSeat(rooms, state.spot, target, seat, agent);
    if (!route) continue;
    const endActivity = activityAt(target);
    return { ...state, route, activity: 'walking', endActivity, endFacing: seat.facing,
      arrivalPause: target.kind === 'lounge' ? LOUNGE_PAUSE_TICKS : 3,
      pause: 0, visits: state.visits + 1, targetRoomId: target.id, seatIndex,
      settling: false, partnerId: undefined, facing: directionBetween(state.spot, route[0], rooms) };
  }
  return { ...state, activity: state.endActivity, partnerId: undefined, pause: 2 };
}

function startConversations(wanderers: Record<string, WanderState>, agents: OfficeAgent[]): void {
  const available = agents.filter((agent) => {
    const state = wanderers[agent.id];
    return idleAgent(agent) && state && !state.route.length && state.pause > 0 && !state.settling
      && state.activity !== 'walking' && state.activity !== 'chatting';
  });
  const paired = new Set<string>();
  for (const first of available) {
    if (paired.has(first.id)) continue;
    const a = wanderers[first.id];
    const second = available.find((candidate) => {
      if (candidate.id === first.id || paired.has(candidate.id)) return false;
      const b = wanderers[candidate.id];
      return b.spot.roomId === a.spot.roomId && Math.hypot(a.spot.x - b.spot.x, a.spot.y - b.spot.y) < 36;
    });
    if (!second) continue;
    wanderers[first.id] = { ...a, activity: 'chatting', pause: Math.max(a.pause, 2), partnerId: second.id };
    const b = wanderers[second.id];
    wanderers[second.id] = { ...b, activity: 'chatting', pause: Math.max(b.pause, 2), partnerId: first.id };
    paired.add(first.id);
    paired.add(second.id);
  }
}

function AgentMarker({ agent, index, spot, room, columns, rows, originX, originY, activity, facing, moveDuration, seatAssigned, seatedStyle, frontOfTable, acrossTable, approachingSeat, settling, partnerName, selected, onSelect }: {
  agent: OfficeAgent;
  index: number;
  spot: RoomSpot;
  room: OfficeRoom;
  columns: number;
  rows: number;
  originX: number;
  originY: number;
  activity: IdleActivity | 'working';
  facing: AgentDirection;
  moveDuration: number;
  seatAssigned: boolean;
  seatedStyle: SeatedStyle;
  frontOfTable: boolean;
  acrossTable: boolean;
  approachingSeat: boolean;
  settling: boolean;
  partnerName?: string;
  selected: boolean;
  onSelect?: (id: string) => void;
}) {
  const size = 72;
  const sitting = seatAssigned && activity !== 'walking' && activity !== 'standing';
  const bubble = activity === 'coffee' ? '☕' : activity === 'chatting' ? index % 2 ? 'Hi!' : '...' : null;
  const label = `${agent.name} - ${partnerName ? `talking with ${partnerName}` : activity}`;
  return <button
    type="button"
    className={`modular-agent ${selected ? 'selected' : ''} ${idleAgent(agent) ? '' : 'active'} ${activity === 'walking' ? 'walking' : ''} ${approachingSeat ? 'approaching-seat' : ''} ${sitting ? 'sitting' : ''} ${sitting && frontOfTable ? 'front-of-table' : ''} ${sitting && acrossTable ? 'across-table' : ''} ${settling ? 'settling' : ''}`}
    style={{
      left: `${((room.gridX ?? 0) - originX + spot.x / 100) / columns * 100}%`,
      top: `${((room.gridY ?? 0) - originY + spot.y / 100) / rows * 100}%`,
      width: size,
      height: size,
      transitionDuration: `${moveDuration}ms, ${moveDuration}ms, ${approachingSeat ? moveDuration : 200}ms`,
      pointerEvents: onSelect ? undefined : 'none',
    }}
    title={idleAgent(agent) && onSelect ? `${label}. Select to choose a chair.` : label}
    aria-label={label}
    onClick={() => onSelect?.(agent.id)}
  >
    <span className={`modular-agent-sprite ${activity === 'walking' ? 'walking' : ''}`}
      style={agentPoseStyle(index, facing, sitting ? 'sitting' : activity === 'walking' ? 'walking' : 'standing', seatedStyle)} />
    <span className={`modular-agent-status status-${agent.status}`} />
    {bubble && <span className="modular-speech">{bubble}</span>}
  </button>;
}

export function ModularOffice({ rooms = [], agents = [], selectedAgentId, selectedRoomId,
  onSelectAgent, onSelectRoom, onDropRoom, onGridSizeChange, className }: OfficeSceneProps) {
  const container = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const city = useRef<CityEnvironmentHandle>(null);
  const zoomRef = useRef(0.5);
  const offset = useRef({ x: 0, y: 0 });
  const previousGridOrigin = useRef<{ x: number; y: number } | null>(null);
  const previousViewportSize = useRef<{ width: number; height: number } | null>(null);
  const previousRoomCount = useRef(0);
  const pan = useRef<{ id: number; x: number; y: number; left: number; top: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const [zoom, setZoom] = useState(0.5);
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });
  const [panMode, setPanMode] = useState(false);
  const [hoveredSlot, setHoveredSlot] = useState('');
  const [wanderers, setWanderers] = useState<Record<string, WanderState>>({});
  const placed = useMemo(() => gridRooms(rooms), [rooms]);
  const agentsRef = useRef(agents);
  const roomsRef = useRef(placed);
  agentsRef.current = agents;
  roomsRef.current = placed;
  const layoutKey = placed.map((room) => `${room.id}:${room.gridX}:${room.gridY}:${roomWallLayout(room)}`).join('|');
  const layoutKeyRef = useRef(layoutKey);
  const viewportWidth = viewportSize.width || 692;
  const viewportHeight = viewportSize.height || 692;
  const roomSize = Math.min(325, Math.max(220, (viewportWidth - 32) / STARTER_GRID_COLUMNS));
  const placementColumns = Math.max(STARTER_GRID_COLUMNS, Math.ceil((viewportWidth - 32) / roomSize));
  const minColumn = placed.length ? Math.min(...placed.map((room) => room.gridX ?? 0)) : 0;
  const maxColumn = placed.length ? Math.max(...placed.map((room) => room.gridX ?? 0)) : 0;
  const minRow = placed.length ? Math.min(...placed.map((room) => room.gridY ?? 0)) : 0;
  const maxRow = placed.length ? Math.max(...placed.map((room) => room.gridY ?? 0)) : 0;
  const fitZoom = !onDropRoom && placed.length ? fitOfficeZoom(viewportWidth, viewportHeight, roomSize,
    maxColumn - minColumn + 1, maxRow - minRow + 1) : 1;
  const defaultZoom = Math.min(0.5, fitZoom);
  const minZoom = Math.min(0.4, fitZoom);
  const visibleX = Math.min(120, viewportWidth / 3, roomSize * zoom / 2);
  const visibleY = Math.min(120, viewportHeight / 3, roomSize * zoom / 2);
  const sideColumns = Math.ceil((viewportWidth - visibleX) / (roomSize * zoom));
  const sideRows = Math.ceil((viewportHeight - visibleY) / (roomSize * zoom));
  const originX = minColumn - sideColumns;
  const originY = minRow - sideRows;
  const columns = Math.max(placementColumns, maxColumn - minColumn + 1 + sideColumns * 2);
  const rows = Math.max(2, maxRow - minRow + 1 + sideRows * 2);
  const slots = Array.from({ length: rows * columns }, (_, index) => ({
    gridX: originX + index % columns,
    gridY: originY + Math.floor(index / columns),
  }));
  const selectedIdleIndex = agents.findIndex((agent) => agent.id === selectedAgentId && idleAgent(agent));
  const selectedIdle = agents[selectedIdleIndex];

  function limitPan() {
    const viewport = container.current;
    const firstSlot = stage.current?.querySelector<HTMLElement>('.modular-slot');
    if (!viewport || !firstSlot || !stage.current) return;
    if (!placed.length) {
      offset.current.x = Math.max(Math.min(0, viewport.clientWidth - stage.current.offsetWidth * zoomRef.current),
        Math.min(0, offset.current.x));
      offset.current.y = Math.max(Math.min(0, viewport.clientHeight - stage.current.offsetHeight * zoomRef.current),
        Math.min(0, offset.current.y));
      return;
    }
    const width = firstSlot.offsetWidth * zoomRef.current;
    const height = firstSlot.offsetHeight * zoomRef.current;
    const left = firstSlot.offsetLeft * zoomRef.current;
    const top = firstSlot.offsetTop * zoomRef.current;
    const visibleX = Math.min(120, viewport.clientWidth / 3, width / 2);
    const visibleY = Math.min(120, viewport.clientHeight / 3, height / 2);
    offset.current.x = Math.max(visibleX - left - (maxColumn - originX + 1) * width,
      Math.min(viewport.clientWidth - visibleX - left - (minColumn - originX) * width, offset.current.x));
    offset.current.y = Math.max(visibleY - top - (maxRow - originY + 1) * height,
      Math.min(viewport.clientHeight - visibleY - top - (minRow - originY) * height, offset.current.y));
    const nearest = placed.map((room) => {
      const x = offset.current.x + left + ((room.gridX ?? 0) - originX) * width;
      const y = offset.current.y + top + ((room.gridY ?? 0) - originY) * height;
      const dx = x + width < visibleX ? visibleX - x - width
        : x > viewport.clientWidth - visibleX ? viewport.clientWidth - visibleX - x : 0;
      const dy = y + height < visibleY ? visibleY - y - height
        : y > viewport.clientHeight - visibleY ? viewport.clientHeight - visibleY - y : 0;
      return { dx, dy, distance: dx * dx + dy * dy };
    }).sort((a, b) => a.distance - b.distance)[0];
    offset.current.x += nearest.dx;
    offset.current.y += nearest.dy;
  }

  function positionStage() {
    if (!stage.current) return;
    limitPan();
    stage.current.style.transform = `translate3d(${offset.current.x}px, ${offset.current.y}px, 0) scale(${zoomRef.current})`;
    const viewport = container.current;
    if (viewport) city.current?.redraw({ originX, originY, roomSize, zoom: zoomRef.current,
      offsetX: offset.current.x, offsetY: offset.current.y,
      width: viewport.clientWidth, height: viewport.clientHeight });
  }

  function zoomAt(value: number, clientX?: number, clientY?: number) {
    const viewport = container.current;
    if (!viewport || !stage.current) return;
    const next = Math.max(minZoom, Math.min(2.5, value));
    if (next === zoomRef.current) return;
    const bounds = viewport.getBoundingClientRect();
    const x = (clientX ?? bounds.left + bounds.width / 2) - bounds.left;
    const y = (clientY ?? bounds.top + bounds.height / 2) - bounds.top;
    const contentX = (x - offset.current.x) / zoomRef.current;
    const contentY = (y - offset.current.y) / zoomRef.current;
    offset.current.x = x - contentX * next;
    offset.current.y = y - contentY * next;
    zoomRef.current = next;
    setZoom(next);
    positionStage();
  }

  function centerStage(viewport: HTMLDivElement, firstSlot: HTMLElement) {
    offset.current.x = viewport.clientWidth / 2 -
      (firstSlot.offsetLeft + ((minColumn + maxColumn + 1) / 2 - originX) * firstSlot.offsetWidth) * zoomRef.current;
    offset.current.y = viewport.clientHeight / 2 -
      (firstSlot.offsetTop + ((minRow + maxRow + 1) / 2 - originY) * firstSlot.offsetHeight) * zoomRef.current;
  }

  function resetView() {
    zoomRef.current = defaultZoom;
    setZoom(defaultZoom);
    const viewport = container.current;
    const firstSlot = stage.current?.querySelector<HTMLElement>('.modular-slot');
    if (placed.length && viewport && firstSlot) centerStage(viewport, firstSlot);
    else offset.current = { x: 0, y: 0 };
    positionStage();
  }

  useEffect(() => {
    const viewport = container.current;
    if (!viewport) return;
    const onWheel = (event: WheelEvent) => {
      const hit = document.elementFromPoint(event.clientX, event.clientY);
      if (hit && !viewport.contains(hit)) return;
      const bounds = viewport.getBoundingClientRect();
      const inside = event.clientX >= bounds.left && event.clientX < bounds.right &&
        event.clientY >= bounds.top && event.clientY < bounds.bottom;
      if (!inside) {
        if (event.ctrlKey) event.preventDefault();
        return;
      }
      if (!event.deltaX && !event.deltaY) return;
      event.preventDefault();
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1;
      if (event.ctrlKey) {
        zoomAt(zoomRef.current * Math.exp(-event.deltaY * scale * 0.004), event.clientX, event.clientY);
        return;
      }
      // Only discrete vertical wheel ticks zoom; pixel-mode gestures otherwise pan.
      const mouseWheel = event.deltaMode !== 0 ||
        (event.deltaX === 0 && (Math.abs(event.deltaY) === 100 || Math.abs(event.deltaY) === 120));
      if (!mouseWheel) {
        offset.current.x -= event.deltaX * scale;
        offset.current.y -= event.deltaY * scale;
        positionStage();
      } else {
        zoomAt(zoomRef.current * Math.exp(-event.deltaY * scale * 0.0015), event.clientX, event.clientY);
      }
    };
    // Trackpad pinches arrive as Ctrl+wheel; two-finger scroll arrives as plain wheel.
    window.addEventListener('wheel', onWheel, { capture: true, passive: false });
    return () => window.removeEventListener('wheel', onWheel, true);
  }, [placed, roomSize, originX, originY, minZoom]);

  useEffect(() => {
    const observer = new ResizeObserver(() => {
      const viewport = container.current;
      if (!viewport) return;
      setViewportSize((current) => current.width === viewport.clientWidth && current.height === viewport.clientHeight
        ? current : { width: viewport.clientWidth, height: viewport.clientHeight });
      positionStage();
    });
    if (container.current) observer.observe(container.current);
    return () => observer.disconnect();
  }, [placed, roomSize, originX, originY]);

  useLayoutEffect(() => {
    const viewport = container.current;
    const firstSlot = stage.current?.querySelector<HTMLElement>('.modular-slot');
    if (!viewport || !firstSlot || !viewportSize.width) return;
    const viewportChanged = previousViewportSize.current?.width !== viewport.clientWidth ||
      previousViewportSize.current?.height !== viewport.clientHeight;
    if (viewportChanged && !onDropRoom) {
      zoomRef.current = defaultZoom;
      setZoom(defaultZoom);
    }
    if (!previousGridOrigin.current || viewportChanged || (previousRoomCount.current === 0) !== (placed.length === 0)) {
      centerStage(viewport, firstSlot);
    } else {
      offset.current.x += (originX - previousGridOrigin.current.x) * roomSize * zoomRef.current;
      offset.current.y += (originY - previousGridOrigin.current.y) * roomSize * zoomRef.current;
    }
    previousGridOrigin.current = { x: originX, y: originY };
    previousViewportSize.current = { width: viewport.clientWidth, height: viewport.clientHeight };
    previousRoomCount.current = placed.length;
    positionStage();
  }, [placed, columns, rows, roomSize, originX, originY, viewportSize.width, viewportSize.height, fitZoom, onDropRoom]);

  useEffect(() => {
    onGridSizeChange?.({ columns, rows, originX, originY, placementColumns });
  }, [columns, rows, originX, originY, placementColumns, onGridSizeChange]);

  function startPan(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0 && event.button !== 1) return;
    const target = event.target instanceof Element ? event.target : null;
    if (event.button === 0 && (target?.closest('.modular-agent, .modular-seat-target') ||
      onDropRoom && !panMode && target?.closest('.modular-room-select'))) return;
    pan.current = { id: event.pointerId, x: event.clientX, y: event.clientY,
      left: offset.current.x, top: offset.current.y, moved: false };
    if (event.button === 1) event.preventDefault();
  }

  function movePan(event: ReactPointerEvent<HTMLDivElement>) {
    const current = pan.current;
    if (!current || current.id !== event.pointerId) return;
    if (!event.buttons) { stopPan(event); return; }
    const dx = event.clientX - current.x;
    const dy = event.clientY - current.y;
    if (!current.moved) {
      if (Math.hypot(dx, dy) < 5) return;
      current.moved = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      event.currentTarget.classList.add('panning');
    }
    offset.current.x = current.left + dx;
    offset.current.y = current.top + dy;
    positionStage();
    event.preventDefault();
  }

  function stopPan(event: ReactPointerEvent<HTMLDivElement>) {
    if (pan.current?.id !== event.pointerId) return;
    if (pan.current.moved) {
      suppressClick.current = true;
      window.setTimeout(() => { suppressClick.current = false; }, 0);
    }
    pan.current = null;
    event.currentTarget.classList.remove('panning');
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  function blockClickAfterPan(event: ReactMouseEvent<HTMLDivElement>) {
    if (!suppressClick.current) return;
    event.preventDefault();
    event.stopPropagation();
    suppressClick.current = false;
  }

  function moveWithKeyboard(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.target !== event.currentTarget) return;
    const movement: Record<string, [number, number]> = {
      ArrowLeft: [60, 0], ArrowRight: [-60, 0], ArrowUp: [0, 60], ArrowDown: [0, -60],
    };
    const change = movement[event.key];
    if (!change) return;
    event.preventDefault();
    offset.current.x += change[0];
    offset.current.y += change[1];
    positionStage();
  }

  function seatSelectedAgent(target: OfficeRoom, seatIndex: number) {
    if (!selectedIdle || !accessibleRooms(placed, selectedIdle).some((room) => room.id === target.id)) return;
    const seat = roomSeats(target, placed)[seatIndex];
    if (!seat) return;
    setWanderers((current) => {
      const now = performance.now();
      const home = homePlacement(selectedIdle, selectedIdleIndex, agents, placed);
      const state = current[selectedIdle.id] ?? (home ? initialWander(home, selectedIdleIndex) : null);
      if (!state || reservedSeats(target, selectedIdle.id, agents, current, placed).has(seatIndex)) return current;
      const destination: RoomSpot = { roomId: target.id, x: seat.x, y: seat.y };
      const route = routeToSeat(placed, state.spot, target, seat, selectedIdle);
      if (!route) return current;
      const alreadyThere = state.spot.roomId === destination.roomId && state.spot.x === destination.x && state.spot.y === destination.y;
      const inFlight = state.activity === 'walking' && state.nextAt > now;
      const endActivity = activityAt(target);
      return { ...current, [selectedIdle.id]: {
        ...state, spot: alreadyThere && !inFlight ? destination : state.spot,
        route: alreadyThere ? [] : route,
        activity: alreadyThere && !inFlight ? endActivity : 'walking', endActivity, endFacing: seat.facing,
        nextAt: inFlight ? state.nextAt : alreadyThere ? now + IDLE_TICK_MS : now,
        moveDuration: inFlight ? state.moveDuration : 0,
        arrivalPause: 12, pause: alreadyThere ? 12 : 0, targetRoomId: target.id,
        seatIndex, partnerId: undefined,
        settling: false,
        facing: inFlight ? state.facing : alreadyThere ? seat.facing : directionBetween(state.spot, route[0], placed),
      } };
    });
  }

  useEffect(() => {
    const layoutChanged = layoutKeyRef.current !== layoutKey;
    layoutKeyRef.current = layoutKey;
    setWanderers((current) => {
      const next: Record<string, WanderState> = {};
      let changed = layoutChanged || Object.keys(current).length !== agents.filter(idleAgent).length;
      agents.forEach((agent, index) => {
        if (!idleAgent(agent)) return;
        const home = homePlacement(agent, index, agents, placed);
        if (!home) return;
        const previous = current[agent.id];
        const walkable = accessibleRooms(placed, agent);
        const valid = !layoutChanged && previous && walkable.some((room) => room.id === previous.spot.roomId)
          && previous.route.every((spot) => walkable.some((room) => room.id === spot.roomId));
        if (valid) next[agent.id] = previous;
        else {
          next[agent.id] = initialWander(home, index);
          changed = true;
        }
      });
      return changed ? next : current;
    });
  }, [agents, placed, layoutKey]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      const now = performance.now();
      setWanderers((current) => {
        const next = { ...current };
        const currentAgents = agentsRef.current;
        const currentRooms = roomsRef.current;
        let changed = false;
        currentAgents.forEach((agent, index) => {
          if (!idleAgent(agent)) return;
          const state = next[agent.id];
          if (!state || state.nextAt > now) return;
          changed = true;
          if (state.route.length) {
            const [spot, ...route] = state.route;
            const duration = walkingDuration(currentRooms, state.spot, spot);
            next[agent.id] = { ...state, spot, route,
              activity: 'walking', settling: false,
              nextAt: now + duration, moveDuration: duration, partnerId: undefined,
              facing: directionBetween(state.spot, spot, currentRooms) };
          } else if (state.settling) {
            next[agent.id] = { ...state, settling: false, pause: state.arrivalPause,
              nextAt: now + IDLE_TICK_MS, moveDuration: 0 };
          } else if (state.activity === 'walking') {
            const settling = state.seatIndex !== null;
            next[agent.id] = { ...state, activity: state.endActivity, facing: state.endFacing, settling,
              pause: state.arrivalPause, nextAt: now + (settling ? 340 : IDLE_TICK_MS), moveDuration: 0 };
          } else if (state.pause > 0) {
            next[agent.id] = { ...state, pause: state.pause - 1, nextAt: now + IDLE_TICK_MS };
          } else {
            const planned = planVisit(agent, index, state, currentAgents, currentRooms, next);
            if (planned.route.length) {
              const [spot, ...route] = planned.route;
              const duration = walkingDuration(currentRooms, state.spot, spot);
              next[agent.id] = { ...planned, spot, route, activity: 'walking',
                settling: false, nextAt: now + duration, moveDuration: duration,
                facing: directionBetween(state.spot, spot, currentRooms) };
            } else next[agent.id] = { ...planned, nextAt: now + IDLE_TICK_MS, moveDuration: 0 };
          }
        });
        if (!changed) return current;
        startConversations(next, currentAgents);
        return next;
      });
    }, 40);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!selectedRoomId) return;
    const viewport = container.current;
    const room = Array.from(container.current?.querySelectorAll<HTMLElement>('.modular-room') ?? [])
      .find((element) => element.dataset.roomId === selectedRoomId);
    if (!room || !viewport) return;
    const bounds = viewport.getBoundingClientRect();
    const target = room.getBoundingClientRect();
    const margin = 20;
    const dx = target.left < bounds.left + margin ? bounds.left + margin - target.left
      : target.right > bounds.right - margin ? bounds.right - margin - target.right : 0;
    const dy = target.top < bounds.top + margin ? bounds.top + margin - target.top
      : target.bottom > bounds.bottom - margin ? bounds.bottom - margin - target.bottom : 0;
    if (dx || dy) {
      offset.current.x += dx;
      offset.current.y += dy;
      positionStage();
    }
  }, [placed, selectedRoomId]);

  return <div className={`modular-office ${onDropRoom ? 'build-mode' : ''} ${panMode ? 'pan-mode' : ''} ${className ?? ''}`}>
    <div ref={container} className="modular-viewport" role="region" aria-label="Office map" tabIndex={0}
      onPointerDown={startPan} onPointerMove={movePan} onPointerUp={stopPan} onPointerCancel={stopPan}
      onClickCapture={blockClickAfterPan} onKeyDown={moveWithKeyboard}>
    {!onDropRoom && <CityEnvironment ref={city} rooms={placed} />}
    <div ref={stage} className="modular-stage" style={{
      gridTemplateColumns: `repeat(${columns}, ${roomSize}px)`, gridAutoRows: roomSize,
    }}>
      {slots.map(({ gridX, gridY }) => {
        const room = placed.find((item) => item.gridX === gridX && item.gridY === gridY);
        const wallLayout = room ? roomWallLayout(room) : 'auto';
        const aboveNeighbor = placed.find((item) => item.gridX === gridX && item.gridY === gridY - 1);
        const belowNeighbor = placed.find((item) => item.gridX === gridX && item.gridY === gridY + 1);
        const leftNeighbor = placed.find((item) => item.gridX === gridX - 1 && item.gridY === gridY);
        const rightNeighbor = placed.find((item) => item.gridX === gridX + 1 && item.gridY === gridY);
        const walls = wallLayout === 'auto'
          ? { top: !aboveNeighbor, right: !rightNeighbor,
            bottom: !belowNeighbor, left: !leftNeighbor }
          : { top: wallLayout.includes('top'), right: wallLayout.includes('right'),
            bottom: wallLayout.includes('bottom'), left: wallLayout.includes('left') };
        const belowLayout = belowNeighbor ? roomWallLayout(belowNeighbor) : 'none';
        const rightDivider = Boolean(room && rightNeighbor && hasAutoSideDoor(room, rightNeighbor));
        const leftDivider = Boolean(room && leftNeighbor && hasAutoSideDoor(leftNeighbor, room));
        const bottomDivider = wallLayout === 'auto' && belowNeighbor && belowLayout !== 'none' && !belowLayout.includes('top');
        const horizontalWallInsets = `${walls.left || leftDivider ? 'inset-left ' : ''}${walls.right || rightDivider ? 'inset-right' : ''}`;
        const hasWallpaper = gridY === minRow && wallLayout !== 'none';
        const roomArt = room && isManagerRoom(room) ? art.manager
          : room?.id === 'planning' || room?.name.toLowerCase() === 'planning' ? art.planning : room ? art[room.kind] : art.department;
        const slotKey = `${gridX}:${gridY}`;
        return <div key={slotKey} className={`modular-slot ${room ? 'occupied' : ''} ${hoveredSlot === slotKey ? 'drop-target' : ''}`}
          style={{ gridColumn: String(gridX - originX + 1), gridRow: String(gridY - originY + 1) }}
          onDragOver={(event) => {
            if (!onDropRoom || !Array.from(event.dataTransfer.types).some((type) => type === NEW_ROOM_DRAG || type === MOVE_ROOM_DRAG)) return;
            event.preventDefault();
            const creating = event.dataTransfer.types.includes(NEW_ROOM_DRAG);
            event.dataTransfer.dropEffect = creating && room ? 'none' : creating ? 'copy' : 'move';
            setHoveredSlot(slotKey);
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node)) setHoveredSlot('');
          }}
          onDrop={(event) => {
            setHoveredSlot('');
            if (!onDropRoom) return;
            const moved = event.dataTransfer.getData(MOVE_ROOM_DRAG);
            const created = event.dataTransfer.getData(NEW_ROOM_DRAG);
            if (!moved && !created) return;
            event.preventDefault();
            if (moved) onDropRoom({ id: moved, gridX, gridY });
            else if (!room) {
              try {
                const { kind, name, wallLayout } = JSON.parse(created) as { kind: OfficeRoom['kind']; name?: string; wallLayout?: WallLayout };
                if (kind === 'department' || kind === 'pantry' || kind === 'lounge')
                  onDropRoom({ kind, name, wallLayout, gridX, gridY });
              } catch { /* Ignore drags from outside the office. */ }
            }
          }}
        >
          {room ? <div className={`modular-room ${hasWallpaper ? 'has-wallpaper' : 'floor-only'} ${walls.top ? 'has-top-edge' : ''}`} data-room-id={room.id}>
            <button type="button" className={`modular-room-select ${selectedRoomId === room.id ? 'selected' : ''}`}
              aria-label={`Select ${room.name.toLowerCase()} room`}
              draggable={Boolean(onDropRoom && !panMode)}
              onDragStart={(event) => {
                if (!onDropRoom || panMode) return;
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData(MOVE_ROOM_DRAG, room.id);
              }}
              onDragEnd={() => setHoveredSlot('')}
              onClick={() => onSelectRoom?.(room.id)}
            >
              <span className="modular-room-art"><img src={roomArt} alt="" draggable={false} /></span>
              {walls.top && <span className="modular-wall-edge top" />}
              {walls.bottom && <span className={`modular-wall-bottom ${horizontalWallInsets}`}><img src={bottomWallArt} alt="" draggable={false} /></span>}
              {walls.left && <span className="modular-wall-edge left" />}
              {walls.right && <span className="modular-wall-edge right" />}
              {leftDivider && <span className="modular-wall-divider vertical left" />}
              {rightDivider && <span className="modular-wall-divider vertical right" />}
              {leftDivider && <span className="modular-door vertical left" aria-hidden="true" />}
              {rightDivider && <span className="modular-door vertical right" aria-hidden="true" />}
              {bottomDivider && <span className={`modular-wall-divider horizontal ${horizontalWallInsets}`}><img src={bottomWallArt} alt="" draggable={false} /></span>}
              {bottomDivider && <span className={`modular-door horizontal ${horizontalWallInsets}`} aria-hidden="true" />}
              <span className="modular-sign">{room.name}</span>
            </button>
          </div> : onDropRoom && <span className="modular-slot-hint">Drop room here</span>}
        </div>;
      })}
      <div className="modular-people-layer" style={{ gridColumn: '1 / -1', gridRow: `1 / ${rows + 1}` }}>
        {selectedIdle && accessibleRooms(placed, selectedIdle).flatMap((room) => {
          const home = homePlacement(selectedIdle, selectedIdleIndex, agents, placed);
          const from = wanderers[selectedIdle.id]?.spot ?? home?.spot;
          if (!from || !roomPath(accessibleRooms(placed, selectedIdle), from.roomId, room.id)) return [];
          const reserved = reservedSeats(room, selectedIdle.id, agents, wanderers, placed);
          return roomSeats(room, placed).map((seat, seatIndex) => reserved.has(seatIndex) ? null :
            <button key={`${room.id}:${seatIndex}`} type="button" className="modular-seat-target"
              style={{
                left: `${((room.gridX ?? 0) - originX + seat.x / 100) / columns * 100}%`,
                top: `${((room.gridY ?? 0) - originY + (seat.y - 6) / 100) / rows * 100}%`,
              }}
              title={`Seat ${selectedIdle.name} in ${room.name}`}
              aria-label={`Seat ${selectedIdle.name} in ${room.name}, chair ${seatIndex + 1}`}
              onClick={() => seatSelectedAgent(room, seatIndex)} />);
        })}
        {agents.map((agent, index) => {
          const state = wanderers[agent.id];
          const home = homePlacement(agent, index, agents, placed);
          const spot = idleAgent(agent) ? state?.spot ?? home?.spot : home?.spot;
          const room = placed.find((item) => item.id === spot?.roomId);
          if (!spot || !room) return null;
          const seatIndex = idleAgent(agent) && state ? state.seatIndex : home?.seatIndex ?? null;
          const partnerName = state?.partnerId ? agents.find((item) => item.id === state.partnerId)?.name : undefined;
          return <AgentMarker key={agent.id} agent={agent} index={index} spot={spot} room={room}
            columns={columns} rows={rows} originX={originX} originY={originY}
            activity={idleAgent(agent) ? state?.activity ?? (home?.seatIndex == null ? 'standing' : 'sitting') : 'working'} partnerName={partnerName}
            facing={idleAgent(agent) ? state?.facing ?? home?.facing ?? 'down' : home?.facing ?? 'down'}
            moveDuration={idleAgent(agent) ? state?.moveDuration ?? 0 : 0}
            seatAssigned={seatIndex !== null}
            seatedStyle={room.kind === 'lounge' ? seatIndex !== null && seatIndex >= 2 ? 'angled' : 'relaxed' : 'engaged'}
            frontOfTable={room.name.toLowerCase() === 'planning' && seatIndex !== null && seatIndex < 3}
            acrossTable={room.name.toLowerCase() === 'planning' && seatIndex !== null && seatIndex >= 3}
            approachingSeat={Boolean(state && state.activity === 'walking' && state.route.length === 0 && seatIndex !== null)}
            settling={state?.settling ?? false}
            selected={agent.id === selectedAgentId} onSelect={onSelectAgent} />;
        })}
        {placed.map((room) => {
          const type = foregroundType(room);
          if (!type) return null;
          return <div key={`front:${room.id}`} className={`modular-furniture-front ${type}`} style={{
            left: `${((room.gridX ?? 0) - originX) / columns * 100}%`,
            top: `${((room.gridY ?? 0) - originY) / rows * 100}%`,
            width: `${100 / columns}%`,
            height: `${100 / rows}%`,
          }} aria-hidden="true">
            {chairLayers[type].map(({ part, seat }) =>
              <img key={part} className={`modular-chair-layer ${part} ${Object.values(wanderers).some((state) =>
                state.settling && state.targetRoomId === room.id && state.seatIndex === seat) ? 'settling' : ''}`}
                src={art[type]} alt="" draggable={false}
                style={{ transform: `translateY(${seatOffset(room, placed)}%)` }} />)}
          </div>;
        })}
      </div>
    </div>
    </div>
    <div className="modular-navigation" role="toolbar" aria-label="Office navigation">
      {onDropRoom && <button type="button" className={panMode ? 'active' : ''} aria-pressed={panMode}
        onClick={() => setPanMode((current) => !current)} title="Pan over rooms; turn off to drag rooms">Pan</button>}
      <button type="button" onClick={() => zoomAt(zoomRef.current - 0.2)} aria-label="Zoom out" disabled={zoom <= minZoom}>−</button>
      <button type="button" onClick={resetView} aria-label="Reset view">{Math.round(zoom * 100)}%</button>
      <button type="button" onClick={() => zoomAt(zoomRef.current + 0.2)} aria-label="Zoom in" disabled={zoom >= 2.5}>+</button>
    </div>
  </div>;
}
