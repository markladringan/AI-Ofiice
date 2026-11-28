export type HarnessMode = 'arg' | 'stdin';
export type AgentRole = 'senior' | 'worker';
export type BrainKind = 'rule' | 'skill';

export interface Harness {
  id: string;
  name: string;
  command: string;
  args: string[];
  mode: HarnessMode;
}

export interface Agent {
  id: string;
  name: string;
  department: string;
  role: AgentRole;
  harnessId: string | null;
  managerId: string | null;
}

export interface Department {
  id: string;
  name: string;
}

export interface BrainDoc {
  id: string;
  name: string;
  kind: BrainKind;
  content: string;
  updatedAt: string;
}

export interface Task {
  id: string;
  title: string;
  prompt: string;
  status: string;
  department: string | null;
  ownerDepartmentId: string | null;
  assignedAgentId: string | null;
  round: number;
  createdAt: string;
  updatedAt: string;
}

export interface TaskMessage {
  id: string;
  taskId: string;
  fromAgentId: string | null;
  fromName: string;
  recipientDepartment: string | null;
  body: string;
  kind: string;
  createdAt: string;
}

export interface Run {
  id: string;
  taskId: string;
  agentId: string;
  harnessId: string;
  status: string;
  exitCode: number | null;
  startedAt: string;
  endedAt: string | null;
}

export interface OfficeRoom {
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
  wallLayout?: import('../office/layout').WallLayout;
  desks?: number;
}

export interface OfficeLayout {
  rooms: OfficeRoom[];
}

export interface Snapshot {
  projectPath: string | null;
  harnesses: Harness[];
  agents: Agent[];
  departments: Department[];
  brainDocs: BrainDoc[];
  tasks: Task[];
  messages: TaskMessage[];
  runs: Run[];
  layout: OfficeLayout;
  maxConcurrentRuns: number;
}

export interface RunOutputEvent {
  runId: string;
  agentId: string;
  taskId: string;
  chunk: string;
  text: string;
}

export type AgentInput = Omit<Agent, 'id'> & { id?: string; cliCommand?: string };
export type BrainDocInput = Pick<BrainDoc, 'name' | 'kind' | 'content'> & { id?: string };
