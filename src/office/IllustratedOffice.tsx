import { useEffect, useRef, useState } from 'react';
import type { OfficeAgent, OfficeSceneProps } from './scene-types';
import { agentSpriteStyle } from './sprites';
import './IllustratedOffice.css';

const imageWidth = 1563;
const imageHeight = 1006;
const aspectRatio = imageWidth / imageHeight;

type Point = { x: number; y: number };

const roomAreas = [
  { id: 'planning', left: 7, top: 15, width: 25, height: 32 },
  { id: 'dev', left: 30, top: 11, width: 25, height: 31 },
  { id: 'qa', left: 53, top: 7, width: 22, height: 34 },
  { id: 'design', left: 73, top: 28, width: 23, height: 26 },
  { id: 'pantry', left: 12, top: 60, width: 30, height: 32 },
  { id: 'lounge', left: 42, top: 57, width: 38, height: 36 },
];

const desks: Record<string, Point[]> = {
  planning: [{ x: 24, y: 38 }, { x: 19, y: 36 }],
  dev: [{ x: 40, y: 34 }, { x: 49, y: 32 }, { x: 45, y: 25 }, { x: 36, y: 28 }],
  qa: [{ x: 62, y: 32 }, { x: 70, y: 29 }, { x: 65, y: 23 }],
  design: [{ x: 82, y: 46 }, { x: 89, y: 42 }, { x: 86, y: 35 }],
};

const hallway: Record<string, Point[]> = {
  planning: [{ x: 27, y: 51 }, { x: 40, y: 54 }],
  dev: [{ x: 47, y: 44 }, { x: 49, y: 54 }],
  qa: [{ x: 68, y: 45 }, { x: 64, y: 54 }],
  design: [{ x: 75, y: 54 }, { x: 64, y: 55 }],
};

function AgentMarker({
  agent,
  index,
  home,
  selected,
  chatting,
  onSelect,
}: {
  agent: OfficeAgent;
  index: number;
  home: Point;
  selected: boolean;
  chatting: boolean;
  onSelect?: (id: string) => void;
}) {
  const [position, setPosition] = useState(home);
  const active = ['running', 'queued', 'reviewing', 'blocked', 'waiting'].includes(agent.status);

  useEffect(() => {
    if (active) {
      setPosition(home);
      return;
    }
    const crossing = hallway[agent.departmentId] ?? [{ x: 49, y: 53 }];
    const breakRoom = index % 2 === 0
      ? [{ x: 35, y: 58 }, { x: 30 + index % 3 * 3, y: 77 }]
      : [{ x: 60, y: 59 }, { x: 65 + index % 3 * 4, y: 75 }];
    const route = [home, ...crossing, ...breakRoom, ...[...crossing].reverse(), home];
    let step = 0;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      step = (step + 1) % route.length;
      setPosition(route[step]);
    }, 2800);
    return () => window.clearInterval(timer);
  }, [active, agent.departmentId, home.x, home.y, index]);

  return (
    <button
      type="button"
      className={`illustrated-agent ${selected ? 'selected' : ''}`}
      style={{ left: `${position.x}%`, top: `${position.y}%`, ...agentSpriteStyle(index) }}
      title={`${agent.name} · ${agent.status}`}
      aria-label={`${agent.name} · ${agent.status}`}
      onClick={() => onSelect?.(agent.id)}
    >
      {chatting && !active && <span className="illustrated-speech">•••</span>}
    </button>
  );
}

export function IllustratedOffice({
  agents = [],
  selectedAgentId,
  selectedRoomId,
  onSelectAgent,
  onSelectRoom,
  className,
}: OfficeSceneProps) {
  const container = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      const imageWidth = Math.min(width, height * aspectRatio);
      setSize({ width: imageWidth, height: imageWidth / aspectRatio });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <div ref={container} className={`illustrated-office ${className ?? ''}`}>
      <div className="illustrated-artboard" style={size}>
        <img src="/starter-office.png" alt="Angled pixel art office with Planning, Dev, QA, Design, Pantry and Lounge" draggable={false} />
        {roomAreas.map((area) => (
          <button
            key={area.id}
            type="button"
            className={`illustrated-room ${selectedRoomId === area.id ? 'selected' : ''}`}
            style={{ left: `${area.left}%`, top: `${area.top}%`, width: `${area.width}%`, height: `${area.height}%` }}
            aria-label={`Select ${area.id} room`}
            onClick={() => onSelectRoom?.(area.id)}
          />
        ))}
        {agents.map((agent, index) => {
          const othersAtDesk = agents.slice(0, index).filter((other) => other.departmentId === agent.departmentId).length;
          const positions = desks[agent.departmentId] ?? [{ x: 50, y: 54 }];
          const home = positions[othersAtDesk % positions.length];
          return (
            <AgentMarker
              key={agent.id}
              agent={agent}
              index={index}
              home={home}
              selected={selectedAgentId === agent.id}
              chatting={agents.filter((other) => other.status === 'idle').length > 1 && index % 3 === 0}
              onSelect={onSelectAgent}
            />
          );
        })}
      </div>
    </div>
  );
}
