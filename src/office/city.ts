import type { OfficeRoom } from './layout';

export type Point = { x: number; y: number };
export type CityBounds = { left: number; right: number; top: number; bottom: number };
export type CityRoads = { left: number; right: number; top: number; bottom: number };
export type CityView = {
  originX: number; originY: number; roomSize: number; zoom: number;
  offsetX: number; offsetY: number; width: number; height: number;
};
export type Heading = 'east' | 'west' | 'south' | 'north';
export type CityZone = 'plaza' | 'sidewalk' | 'horizontal-road' | 'vertical-road' | 'intersection' | 'district';

export function cityBounds(rooms: OfficeRoom[]): CityBounds {
  if (!rooms.length) return { left: 0, right: 2, top: 0, bottom: 1 };
  return {
    left: Math.min(...rooms.map((room) => room.gridX ?? 0)),
    right: Math.max(...rooms.map((room) => room.gridX ?? 0)),
    top: Math.min(...rooms.map((room) => room.gridY ?? 0)),
    bottom: Math.max(...rooms.map((room) => room.gridY ?? 0)),
  };
}

export function cityRoads(bounds: CityBounds): CityRoads {
  return { left: bounds.left - 1, right: bounds.right + 1,
    top: bounds.top - 1, bottom: bounds.bottom + 1 };
}

export function cityZone(x: number, y: number, bounds: CityBounds): CityZone {
  const roads = cityRoads(bounds);
  const horizontal = y === roads.top || y === roads.bottom;
  const vertical = x === roads.left || x === roads.right;
  if (horizontal && vertical) return 'intersection';
  if (horizontal) return 'horizontal-road';
  if (vertical) return 'vertical-road';
  if (x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom) return 'plaza';
  if (x >= roads.left && x <= roads.right && y >= roads.top && y <= roads.bottom) return 'sidewalk';
  return 'district';
}

export function cityHash(x: number, y: number, salt = 0): number {
  let value = Math.imul(x ^ salt, 374761393) + Math.imul(y + salt, 668265263);
  value = Math.imul(value ^ value >>> 13, 1274126177);
  return (value ^ value >>> 16) >>> 0;
}

export function visibleWorld(view: CityView) {
  const scale = view.roomSize * view.zoom;
  const shiftX = view.offsetX + view.zoom * (16 - view.originX * view.roomSize);
  const shiftY = view.offsetY + view.zoom * (16 - view.originY * view.roomSize);
  return { left: -shiftX / scale, right: (view.width - shiftX) / scale,
    top: -shiftY / scale, bottom: (view.height - shiftY) / scale,
    scale, shiftX, shiftY };
}

const vector = (heading: Heading): Point => heading === 'east' ? { x: 1, y: 0 }
  : heading === 'west' ? { x: -1, y: 0 }
  : heading === 'south' ? { x: 0, y: 1 } : { x: 0, y: -1 };
const horizontal = (heading: Heading) => heading === 'east' || heading === 'west';
const lane = (axis: number, heading: Heading) => axis + (heading === 'east' || heading === 'north' ? 0.64 : 0.36);
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

export type CityRoute = {
  points: Point[]; lengths: number[]; total: number;
  entryLane: string; exitLane: string; turnAt: number;
  intersections: Point[];
};

export function cityRoute(roads: CityRoads, view: ReturnType<typeof visibleWorld>,
  heading: Heading, roadIndex: 0 | 1, turn?: { axis: number; heading: Heading }): CityRoute {
  const isHorizontal = horizontal(heading);
  const axis = isHorizontal ? [roads.top, roads.bottom][roadIndex] : [roads.left, roads.right][roadIndex];
  const value = lane(axis, heading);
  const start: Point = heading === 'east' ? { x: view.left - 0.6, y: value }
    : heading === 'west' ? { x: view.right + 0.6, y: value }
    : heading === 'south' ? { x: value, y: view.top - 0.6 }
    : { x: value, y: view.bottom + 0.6 };
  const end: Point = heading === 'east' ? { x: view.right + 0.6, y: value }
    : heading === 'west' ? { x: view.left - 0.6, y: value }
    : heading === 'south' ? { x: value, y: view.bottom + 0.6 }
    : { x: value, y: view.top - 0.6 };
  const entryLane = `${isHorizontal ? 'h' : 'v'}:${axis}:${heading}`;
  const points = [start];
  let exitLane = entryLane;
  let turnAt = Number.POSITIVE_INFINITY;
  if (turn && horizontal(turn.heading) !== isHorizontal) {
    const crossing = lane(turn.axis, turn.heading);
    const corner = isHorizontal ? { x: crossing, y: value } : { x: value, y: crossing };
    const forward = vector(heading);
    const after = vector(turn.heading);
    const ahead = (corner.x - start.x) * forward.x + (corner.y - start.y) * forward.y;
    const remaining = (end.x - corner.x) * forward.x + (end.y - corner.y) * forward.y;
    if (ahead > 0.8 && remaining > 0.8) {
      const before = { x: corner.x - forward.x * 0.2, y: corner.y - forward.y * 0.2 };
      const afterCorner = { x: corner.x + after.x * 0.2, y: corner.y + after.y * 0.2 };
      points.push(before);
      for (let step = 1; step <= 6; step++) {
        const t = step / 6;
        points.push({
          x: (1 - t) ** 2 * before.x + 2 * (1 - t) * t * corner.x + t ** 2 * afterCorner.x,
          y: (1 - t) ** 2 * before.y + 2 * (1 - t) * t * corner.y + t ** 2 * afterCorner.y,
        });
      }
      turnAt = distance(start, before) + 0.2;
      exitLane = `${isHorizontal ? 'v' : 'h'}:${turn.axis}:${turn.heading}`;
      points.push(turn.heading === 'east' ? { x: view.right + 0.6, y: crossing }
        : turn.heading === 'west' ? { x: view.left - 0.6, y: crossing }
        : turn.heading === 'south' ? { x: crossing, y: view.bottom + 0.6 }
        : { x: crossing, y: view.top - 0.6 });
    }
  }
  if (points.length === 1) points.push(end);
  const lengths = [0];
  for (let index = 1; index < points.length; index++) lengths.push(lengths[index - 1] + distance(points[index - 1], points[index]));
  const intersections = isHorizontal
    ? [roads.left, roads.right].map((x) => ({ x: x + 0.5, y: axis + 0.5 }))
    : [roads.top, roads.bottom].map((y) => ({ x: axis + 0.5, y: y + 0.5 }));
  if (turnAt !== Number.POSITIVE_INFINITY && turn) {
    intersections.push(...(isHorizontal
      ? [roads.top, roads.bottom].map((y) => ({ x: turn.axis + 0.5, y: y + 0.5 }))
      : [roads.left, roads.right].map((x) => ({ x: x + 0.5, y: turn.axis + 0.5 }))));
  }
  return { points, lengths, total: lengths.at(-1) ?? 0, entryLane, exitLane, turnAt, intersections };
}

export function routePosition(route: CityRoute, traveled: number): { point: Point; angle: number } {
  const clamped = Math.max(0, Math.min(route.total, traveled));
  for (let index = 1; index < route.points.length; index++) {
    if (clamped > route.lengths[index] && index < route.points.length - 1) continue;
    const start = route.points[index - 1];
    const end = route.points[index];
    const length = route.lengths[index] - route.lengths[index - 1];
    const t = length ? (clamped - route.lengths[index - 1]) / length : 0;
    return { point: { x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t },
      angle: Math.atan2(end.y - start.y, end.x - start.x) };
  }
  return { point: route.points[0], angle: 0 };
}

export type CityVehicle = {
  id: number; kind: number; hue: number; speed: number;
  route: CityRoute; traveled: number;
};
export type Traffic = { cars: CityVehicle[]; nextId: number; spawnIn: number };

function vehicleLane(car: CityVehicle, traveled = car.traveled) {
  return traveled < car.route.turnAt ? car.route.entryLane : car.route.exitLane;
}

export function moveTraffic(cars: CityVehicle[], seconds: number): CityVehicle[] {
  const step = Math.min(Math.max(seconds, 0), 0.08);
  for (const car of cars) {
    const next = Math.min(car.route.total, car.traveled + car.speed * step);
    const candidate = routePosition(car.route, next).point;
    const current = routePosition(car.route, car.traveled).point;
    const angle = routePosition(car.route, next).angle;
    const forward = { x: Math.cos(angle), y: Math.sin(angle) };
    const blocked = cars.some((other) => {
      if (other === car) return false;
      const at = routePosition(other.route, other.traveled).point;
      const gap = distance(candidate, at);
      if (gap < 0.48 && vehicleLane(car, next) === vehicleLane(other)) {
        return (at.x - current.x) * forward.x + (at.y - current.y) * forward.y > -0.1;
      }
      return car.route.intersections.some((crossing) =>
        distance(candidate, crossing) < 0.42 && distance(current, crossing) >= 0.42 && distance(at, crossing) < 0.42);
    });
    if (!blocked) car.traveled = next;
  }
  return cars.filter((car) => car.traveled < car.route.total);
}

export function spawnTraffic(traffic: Traffic, roads: CityRoads, view: ReturnType<typeof visibleWorld>,
  random = Math.random): boolean {
  const choices: Array<{ heading: Heading; roadIndex: 0 | 1 }> = [];
  for (const [index, row] of [roads.top, roads.bottom].entries()) {
    if (row + 0.5 >= view.top - 0.5 && row + 0.5 <= view.bottom + 0.5)
      choices.push({ heading: 'east', roadIndex: index as 0 | 1 }, { heading: 'west', roadIndex: index as 0 | 1 });
  }
  for (const [index, column] of [roads.left, roads.right].entries()) {
    if (column + 0.5 >= view.left - 0.5 && column + 0.5 <= view.right + 0.5)
      choices.push({ heading: 'north', roadIndex: index as 0 | 1 }, { heading: 'south', roadIndex: index as 0 | 1 });
  }
  if (!choices.length || traffic.cars.length >= 18) return false;
  const choice = choices[Math.floor(random() * choices.length)];
  const crossingAxes = horizontal(choice.heading) ? [roads.left, roads.right] : [roads.top, roads.bottom];
  const turnHeading: Heading = horizontal(choice.heading)
    ? random() < 0.5 ? 'north' : 'south' : random() < 0.5 ? 'east' : 'west';
  const turn = random() < 0.42 ? { axis: crossingAxes[Math.floor(random() * crossingAxes.length)], heading: turnHeading } : undefined;
  const route = cityRoute(roads, view, choice.heading, choice.roadIndex, turn);
  const start = route.points[0];
  if (traffic.cars.some((car) => car.route.entryLane === route.entryLane &&
    distance(routePosition(car.route, car.traveled).point, start) < 0.8)) return false;
  const kind = Math.floor(random() * 6);
  traffic.cars.push({ id: traffic.nextId++, kind, hue: [-18, 0, 0, 15, 28][Math.floor(random() * 5)],
    speed: (kind === 4 ? 0.42 : 0.55) + random() * 0.35, route, traveled: 0 });
  return true;
}
