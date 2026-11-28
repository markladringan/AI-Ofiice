import type { OfficeRoom, WallLayout } from './layout';

export type OfficeAgent = {
  id: string;
  name: string;
  departmentId: string;
  status: 'idle' | 'queued' | 'running' | 'waiting' | 'blocked' | 'reviewing' | 'walking' | 'done';
  role?: string;
  isManager?: boolean;
};

export type OfficeGridSize = { columns: number; rows: number; originX: number; originY: number; placementColumns: number };

export type OfficeSceneProps = {
  rooms?: OfficeRoom[];
  agents?: OfficeAgent[];
  selectedAgentId?: string | null;
  selectedRoomId?: string | null;
  onSelectAgent?: (agentId: string) => void;
  onSelectRoom?: (roomId: string) => void;
  onDropRoom?: (drop: { id?: string; kind?: OfficeRoom['kind']; name?: string; wallLayout?: WallLayout; gridX: number; gridY: number }) => void;
  onGridSizeChange?: (size: OfficeGridSize) => void;
  className?: string;
};
