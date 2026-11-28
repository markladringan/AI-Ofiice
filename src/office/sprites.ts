import type { CSSProperties } from 'react';

export function agentSpriteStyle(index: number): CSSProperties {
  const cell = index % 6;
  return {
    backgroundImage: 'url(/agent-sprites.webp)',
    backgroundSize: '300% 200%',
    backgroundPosition: `${(cell % 3) * 50}% ${Math.floor(cell / 3) * 100}%`,
  };
}

export type AgentDirection = 'down' | 'up' | 'left' | 'right';
export type AgentPose = 'standing' | 'walking' | 'sitting';
export type SeatedStyle = 'relaxed' | 'engaged' | 'angled';

const poseSheets = [
  'blue-shirt', 'red-blouse', 'dark-jacket',
  'blue-ponytail', 'green-sweater', 'orange-blouse',
];

// Walking guides have four directions; seated guides match the chair's facing.
export function agentPoseStyle(index: number, direction: AgentDirection, pose: AgentPose, seatedStyle: SeatedStyle = 'relaxed'): CSSProperties {
  const sheet = poseSheets[index % poseSheets.length];
  if (pose === 'sitting' && seatedStyle !== 'angled') {
    const position = { down: '0% 0%', up: '100% 0%', right: '0% 100%', left: '100% 100%' }[direction];
    return {
      backgroundImage: `url(/agent-poses/${sheet}-${seatedStyle === 'engaged' ? 'engaged' : 'seated'}.png)`,
      backgroundSize: '200% 200%',
      backgroundPosition: position,
    };
  }
  const column = { down: 2, up: 1, right: 2, left: 0 }[direction];
  const x = `${column * 100 / 3}%`;
  return {
    backgroundImage: `url(/agent-poses/${sheet}.png)`,
    backgroundSize: '400% 300%',
    backgroundPosition: `${x} ${pose === 'sitting' ? '100%' : '0%'}`,
    '--sprite-x': x,
  } as CSSProperties;
}
