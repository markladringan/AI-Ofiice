import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type {
  AgentInput,
  BrainDocInput,
  OfficeLayout,
  RunOutputEvent,
  Snapshot,
} from './types';
import { isPreviewMode, previewRunOutput, previewSnapshot } from './preview';

export interface CliAvailability { command: string; installed: boolean; source: string | null }

const call = <T>(command: string, arguments_?: Record<string, unknown>): Promise<T> => {
  if (!isPreviewMode) return invoke<T>(command, arguments_);
  if (command === 'load_state') return Promise.resolve(structuredClone(previewSnapshot) as T);
  if (command === 'get_run_output') return Promise.resolve(previewRunOutput as T);
  return Promise.reject(new Error('This is a visual preview. Open the Tauri desktop app to make changes or run agents.'));
};

export const api = {
  getSnapshot: () => call<Snapshot>('load_state'),
  setProjectPath: (path: string) => call<void>('set_project_path', { path }),
  saveAgent: (input: AgentInput) => call<void>('save_agent', { input }),
  removeAgent: (id: string) => call<void>('delete_agent', { id }),
  saveDepartment: (name: string, id?: string) =>
    call<void>('save_department', { input: { id, name } }),
  deleteDepartment: (id: string) => call<void>('delete_department', { id }),
  submitTask: (text: string, departmentId: string | null = null, agentId: string | null = null) =>
    call<void>('create_task', {
      input: {
        title: text.trim().split('\n')[0].slice(0, 72) || 'New task',
        prompt: text,
        departmentId,
        agentId,
      },
    }),
  removeTask: (id: string) => call<void>('delete_task', { id }),
  sendTaskMessage: (taskId: string, text: string) =>
    call<void>('add_task_message', { taskId, body: text }),
  startTask: (taskId: string) => call<void>('start_task', { taskId }),
  runTask: (taskId: string) => call<void>('start_task', { taskId }),
  stopTask: (taskId: string) => call<void>('stop_task', { taskId }),
  cancelRun: (runId: string) => call<void>('cancel_run', { runId }),
  getRunOutput: (runId: string) => call<string>('get_run_output', { runId }),
  importBrainText: (name: string, content: string, kind: 'rule' | 'skill') =>
    call<void>('save_brain_doc', { input: { name, kind, content } }),
  saveBrainDoc: (input: BrainDocInput) =>
    call<void>('save_brain_doc', { input }),
  deleteBrainDoc: (id: string) => call<void>('delete_brain_doc', { id }),
  saveLayout: (layout: OfficeLayout) => call<void>('save_layout', { layout }),
  setMaxConcurrentRuns: (limit: number) =>
    call<void>('set_max_concurrent_runs', { limit }),
  listAvailableClis: () => call<CliAvailability[]>('list_available_clis'),
  startTerminal: (id: string, agentId: string | null, taskId: string | null, rows: number, cols: number, cliCommand?: string) =>
    call<string>('start_terminal', { id, agentId, taskId, rows, cols, cliCommand: cliCommand ?? null }),
  writeTerminal: (id: string, data: string) => call<void>('write_terminal', { id, data }),
  resizeTerminal: (id: string, rows: number, cols: number) =>
    call<void>('resize_terminal', { id, rows, cols }),
  closeTerminal: (id: string) => call<void>('close_terminal', { id }),
  subscribeTerminalOutput: (callback: (event: { id: string; bytes: number[] }) => void) =>
    isPreviewMode ? Promise.resolve(() => {}) : listen<{ id: string; bytes: number[] }>('terminal-output', (event) => callback(event.payload)),
  subscribeTerminalExit: (callback: (event: { id: string; exitCode: number | null }) => void) =>
    isPreviewMode ? Promise.resolve(() => {}) : listen<{ id: string; exitCode: number | null }>('terminal-exit', (event) => callback(event.payload)),
  subscribeRunEvents: async (
    callback: (event: RunOutputEvent) => void,
  ): Promise<UnlistenFn> =>
    isPreviewMode
      ? () => {}
      : listen<Omit<RunOutputEvent, 'text'>>('run-output', (event) => {
          callback({ ...event.payload, text: event.payload.chunk });
        }),
  subscribeStateChanges: async (callback: () => void): Promise<UnlistenFn> =>
    isPreviewMode ? () => {} : listen('office-state-changed', callback),
};
