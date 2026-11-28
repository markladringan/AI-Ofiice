import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import type { OfficeRoom } from './layout';
import { cityBounds, cityHash, cityRoads, cityZone, moveTraffic, routePosition, spawnTraffic, visibleWorld } from './city';
import type { CityView, Traffic } from './city';

export type CityEnvironmentHandle = { redraw: (view: CityView) => void };
type CityImages = Partial<Record<'pavement' | 'buildings' | 'props' | 'vehicles', HTMLImageElement>>;
type CityCanvases = Record<'ground' | 'buildings' | 'vehicles' | 'lighting', HTMLCanvasElement | null>;
const PROP_CROPS = [
  [0.18, 0.13, 0.79, 0.85], [0.1, 0.37, 0.92, 0.72],
  [0.17, 0.34, 0.83, 0.71], [0.39, 0.22, 0.64, 0.82],
  [0.12, 0.34, 0.9, 0.68], [0.3, 0.35, 0.74, 0.69],
];

function canvasContext(canvas: HTMLCanvasElement | null, view: CityView) {
  if (!canvas || !view.width || !view.height) return null;
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  const width = Math.ceil(view.width * ratio);
  const height = Math.ceil(view.height * ratio);
  if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const visible = visibleWorld(view);
  ctx.setTransform(visible.scale * ratio, 0, 0, visible.scale * ratio,
    visible.shiftX * ratio, visible.shiftY * ratio);
  ctx.imageSmoothingEnabled = false;
  return { ctx, visible };
}

function sprite(ctx: CanvasRenderingContext2D, image: HTMLImageElement | undefined,
  columns: number, rows: number, index: number, x: number, y: number, width: number, height: number,
  crop = [0, 0, 1, 1]) {
  if (!image) return;
  const cellWidth = image.naturalWidth / columns;
  const cellHeight = image.naturalHeight / rows;
  ctx.drawImage(image, (index % columns + crop[0]) * cellWidth,
    (Math.floor(index / columns) + crop[1]) * cellHeight,
    (crop[2] - crop[0]) * cellWidth, (crop[3] - crop[1]) * cellHeight, x, y, width, height);
}

function roadTile(ctx: CanvasRenderingContext2D, x: number, y: number, horizontal: boolean, vertical: boolean) {
  ctx.fillStyle = '#252a47';
  if (horizontal) ctx.fillRect(x, y + 0.23, 1, 0.54);
  if (vertical) ctx.fillRect(x + 0.23, y, 0.54, 1);
  ctx.fillStyle = '#71809d';
  if (horizontal) { ctx.fillRect(x, y + 0.22, 1, 0.025); ctx.fillRect(x, y + 0.76, 1, 0.025); }
  if (vertical) { ctx.fillRect(x + 0.22, y, 0.025, 1); ctx.fillRect(x + 0.76, y, 0.025, 1); }
  if (horizontal && vertical) {
    ctx.fillStyle = '#252a47';
    ctx.fillRect(x + 0.23, y + 0.23, 0.54, 0.54);
    ctx.fillStyle = '#e7d8c8';
    for (let stripe = 0; stripe < 6; stripe++) {
      const at = 0.28 + stripe * 0.075;
      ctx.fillRect(x + at, y + 0.255, 0.04, 0.085);
      ctx.fillRect(x + at, y + 0.66, 0.04, 0.085);
      ctx.fillRect(x + 0.255, y + at, 0.085, 0.04);
      ctx.fillRect(x + 0.66, y + at, 0.085, 0.04);
    }
  } else {
    ctx.fillStyle = '#e6bd6f';
    if (horizontal) for (let dash = 0; dash < 4; dash++) ctx.fillRect(x + dash * 0.25 + 0.045, y + 0.495, 0.13, 0.013);
    if (vertical) for (let dash = 0; dash < 4; dash++) ctx.fillRect(x + 0.495, y + dash * 0.25 + 0.045, 0.013, 0.13);
  }
}

function propIndex(x: number, y: number, zone: string) {
  const hash = cityHash(x, y, 11);
  if (zone === 'sidewalk' && hash % 4 !== 0) return -1;
  if (zone === 'plaza' && hash % 11 !== 0) return -1;
  return hash % 6;
}

function drawProp(ctx: CanvasRenderingContext2D, images: CityImages, index: number, centerX: number, centerY: number) {
  const sizes = [[0.44, 0.56], [0.68, 0.26], [0.47, 0.32], [0.22, 0.52], [0.6, 0.25], [0.28, 0.3]];
  const [width, height] = sizes[index];
  sprite(ctx, images.props, 3, 2, index, centerX - width / 2, centerY - height / 2,
    width, height, PROP_CROPS[index]);
}

function lampGlow(ctx: CanvasRenderingContext2D, x: number, y: number) {
  const glow = ctx.createRadialGradient(x, y - 0.12, 0, x, y - 0.12, 0.5);
  glow.addColorStop(0, '#ffce7855');
  glow.addColorStop(1, '#ffce7800');
  ctx.fillStyle = glow;
  ctx.fillRect(x - 0.5, y - 0.62, 1, 1);
}

function vehicleSprite(ctx: CanvasRenderingContext2D, image: HTMLImageElement | undefined,
  kind: number, x: number, y: number, angle: number, hue = 0, scale = 1) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.filter = hue ? `hue-rotate(${hue}deg)` : 'none';
  sprite(ctx, image, 3, 2, kind, -0.28 * scale, -0.16 * scale, 0.56 * scale, 0.32 * scale);
  ctx.restore();
}

function parkingLot(ctx: CanvasRenderingContext2D, images: CityImages, x: number, y: number) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(1.85, 1.85);
  ctx.fillStyle = '#363b58';
  ctx.fillRect(0.055, 0.07, 0.89, 0.84);
  ctx.strokeStyle = '#aeb1bb';
  ctx.lineWidth = 0.008;
  for (let spot = 0; spot < 3; spot++) {
    const line = 0.08 + spot * 0.29;
    ctx.beginPath(); ctx.moveTo(line, 0.17); ctx.lineTo(line, 0.45); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(line, 0.54); ctx.lineTo(line, 0.84); ctx.stroke();
  }
  if (cityHash(x, y, 21) % 4 !== 0)
    vehicleSprite(ctx, images.vehicles, cityHash(x, y, 22) % 6, 0.24, 0.34, Math.PI / 2, 0, 0.55);
  if (cityHash(x, y, 23) % 3 !== 0)
    vehicleSprite(ctx, images.vehicles, cityHash(x, y, 24) % 6, 0.72, 0.68, -Math.PI / 2, 0, 0.55);
  ctx.restore();
}

export const CityEnvironment = forwardRef<CityEnvironmentHandle, { rooms: OfficeRoom[] }>(function CityEnvironment({ rooms }, ref) {
  const canvases = useRef<CityCanvases>({ ground: null, buildings: null, vehicles: null, lighting: null });
  const images = useRef<CityImages>({});
  const view = useRef<CityView | null>(null);
  const bounds = cityBounds(rooms);
  const boundsRef = useRef(bounds);
  boundsRef.current = bounds;
  const traffic = useRef<Traffic>({ cars: [], nextId: 1, spawnIn: 0 });
  const pendingDraw = useRef(0);
  const drawRef = useRef<() => void>(() => {});
  const roadsKey = `${bounds.left}:${bounds.right}:${bounds.top}:${bounds.bottom}`;

  drawRef.current = () => {
    if (pendingDraw.current) return;
    pendingDraw.current = requestAnimationFrame(() => {
      pendingDraw.current = 0;
      const current = view.current;
      if (!current) return;
      const ground = canvasContext(canvases.current.ground, current);
      const buildings = canvasContext(canvases.current.buildings, current);
      const lighting = canvasContext(canvases.current.lighting, current);
      if (!ground || !buildings || !lighting) return;
      const { visible } = ground;
      const art = images.current;
      const office = boundsRef.current;
      const roads = cityRoads(office);
      const x0 = Math.floor(visible.left) - 2, x1 = Math.ceil(visible.right) + 1;
      const y0 = Math.floor(visible.top) - 2, y1 = Math.ceil(visible.bottom) + 1;
      ground.ctx.fillStyle = '#796c8c';
      ground.ctx.fillRect(visible.left, visible.top, visible.right - visible.left, visible.bottom - visible.top);
      if (art.pavement) {
        for (let y = Math.floor(y0 / 2) * 2; y <= y1; y += 2)
          for (let x = Math.floor(x0 / 2) * 2; x <= x1; x += 2)
            ground.ctx.drawImage(art.pavement, x, y, 2, 2);
      }
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const zone = cityZone(x, y, office);
        if (zone === 'horizontal-road' || zone === 'vertical-road' || zone === 'intersection') {
          roadTile(ground.ctx, x, y, zone !== 'vertical-road', zone !== 'horizontal-road');
          if (zone === 'horizontal-road') {
            const nearOffice = y === roads.bottom ? y + 0.16 : y + 0.84;
            if (x % 2 === 0) drawProp(buildings.ctx, art, x % 4 === 0 ? 4 : 1, x + 0.5, nearOffice);
            else if (x % 3 === 1) {
              drawProp(buildings.ctx, art, 3, x + 0.5, nearOffice);
              lampGlow(lighting.ctx, x + 0.5, nearOffice);
            }
          }
          if (zone === 'vertical-road') {
            const outside = x === roads.left ? x + 0.16 : x + 0.84;
            const inside = x === roads.left ? x + 0.86 : x + 0.14;
            if (y % 2 === 0) drawProp(buildings.ctx, art, 0, outside, y + 0.5);
            else if (y % 3 === 1) {
              drawProp(buildings.ctx, art, 3, inside, y + 0.5);
              lampGlow(lighting.ctx, inside, y + 0.5);
            }
          }
          continue;
        }
        if (zone === 'district' && x % 2 === 0 && y % 2 === 0 &&
            cityZone(x + 1, y, office) === 'district' &&
            cityZone(x, y + 1, office) === 'district' &&
            cityZone(x + 1, y + 1, office) === 'district') {
          if (cityHash(x, y, 5) % 5 === 0) parkingLot(buildings.ctx, art, x + 0.08, y + 0.08);
          else sprite(buildings.ctx, art.buildings, 2, 2, cityHash(x, y, 6) % 4,
            x + 0.05, y + 0.05, 1.9, 1.9);
          continue;
        }
        if (zone === 'district') continue;
        const prop = propIndex(x, y, zone);
        if (prop < 0) continue;
        drawProp(buildings.ctx, art, prop, x + 0.5, y + 0.5);
        if (prop === 3) lampGlow(lighting.ctx, x + 0.5, y + 0.5);
      }
    });
  };

  useImperativeHandle(ref, () => ({ redraw(next) { view.current = next; drawRef.current(); } }), []);

  useEffect(() => {
    traffic.current = { cars: [], nextId: 1, spawnIn: 0 };
    drawRef.current();
  }, [roadsKey]);

  useEffect(() => {
    let mounted = true;
    const assets = {
      pavement: '/rooms/city-pavement.png', buildings: '/rooms/city-buildings.png',
      props: '/rooms/city-props.png', vehicles: '/rooms/city-vehicles.png',
    } as const;
    for (const [name, url] of Object.entries(assets) as Array<[keyof CityImages, string]>) {
      const image = new Image();
      image.onload = () => { if (mounted) { images.current[name] = image; drawRef.current(); } };
      image.src = url;
    }
    return () => { mounted = false; cancelAnimationFrame(pendingDraw.current); pendingDraw.current = 0; };
  }, []);

  useEffect(() => {
    let frame = 0;
    let last = performance.now();
    const animate = (now: number) => {
      const seconds = Math.min((now - last) / 1000, 0.08);
      last = now;
      const current = view.current;
      if (!document.hidden && current) {
        const roads = cityRoads(boundsRef.current);
        const visible = visibleWorld(current);
        const state = traffic.current;
        state.cars = moveTraffic(state.cars, seconds);
        state.spawnIn -= seconds;
        if (state.spawnIn <= 0) {
          spawnTraffic(state, roads, visible);
          state.spawnIn = 1.2 + Math.random() * 2.2;
        }
        const layer = canvasContext(canvases.current.vehicles, current);
        if (layer) for (const car of state.cars) {
          const { point, angle } = routePosition(car.route, car.traveled);
          if (point.x < visible.left - 1 || point.x > visible.right + 1 ||
              point.y < visible.top - 1 || point.y > visible.bottom + 1) continue;
          vehicleSprite(layer.ctx, images.current.vehicles, car.kind, point.x, point.y, angle, car.hue,
            car.kind === 4 ? 1.2 : 1);
        }
      }
      frame = requestAnimationFrame(animate);
    };
    frame = requestAnimationFrame(animate);
    return () => cancelAnimationFrame(frame);
  }, []);

  return <div className="city-environment" aria-hidden="true">
    {(['ground', 'buildings', 'vehicles', 'lighting'] as const).map((layer) =>
      <canvas key={layer} className={`city-layer city-${layer}`}
        ref={(element) => { canvases.current[layer] = element; }} />)}
  </div>;
});
