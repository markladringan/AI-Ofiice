import { DEFAULT_ROOMS } from '../office/layout';
import type { Snapshot } from './types';

export const isPreviewMode =
  typeof window !== 'undefined' && !('__TAURI_INTERNALS__' in window);

const now = new Date().toISOString();

// The browser view is a visual sample. The Tauri backend owns all real data and CLI runs.
export const previewSnapshot: Snapshot = {
  projectPath: 'Studio Project · preview',
  harnesses: [
    { id: 'preview-codex', name: 'Codex', command: 'codex', args: ['exec', '{prompt}'], mode: 'arg' },
    { id: 'preview-claude', name: 'Claude Code', command: 'claude', args: ['--print', '{prompt}'], mode: 'arg' },
  ],
  agents: [
    { id: 'office-manager', name: 'Manager', department: 'Manager', role: 'senior', harnessId: null, managerId: null },
    { id: 'senior-planning', name: 'Senior Planning', department: 'Planning', role: 'senior', harnessId: 'preview-codex', managerId: null },
    { id: 'senior-dev', name: 'Senior Dev', department: 'Dev', role: 'senior', harnessId: 'preview-claude', managerId: null },
    { id: 'worker-dev', name: 'UI Worker', department: 'Dev', role: 'worker', harnessId: 'preview-codex', managerId: 'senior-dev' },
    { id: 'senior-qa', name: 'Senior QA', department: 'QA', role: 'senior', harnessId: 'preview-codex', managerId: null },
    { id: 'senior-design', name: 'Senior Design', department: 'Design', role: 'senior', harnessId: 'preview-claude', managerId: null },
  ],
  departments: [
    { id: 'manager', name: 'Manager' },
    { id: 'planning', name: 'Planning' },
    { id: 'dev', name: 'Dev' },
    { id: 'qa', name: 'QA' },
    { id: 'design', name: 'Design' },
  ],
  brainDocs: [{
    id: 'preview-rules',
    name: 'office-rules.md',
    kind: 'rule',
    content: '# Office rules\n\n- Manager assigns department work.\n- QA checks completed work.\n- Agents share findings in the task chat.',
    updatedAt: now,
  }],
  tasks: [{
    id: 'preview-task',
    title: 'Check the settings function',
    prompt: 'Check the settings function and fix any issue.',
    status: 'running',
    department: 'QA',
    ownerDepartmentId: null,
    assignedAgentId: null,
    round: 0,
    createdAt: now,
    updatedAt: now,
  }],
  messages: [
    { id: 'preview-message-1', taskId: 'preview-task', fromAgentId: null, fromName: 'You', recipientDepartment: 'Manager', body: 'Check if the settings function is working.', kind: 'task', createdAt: now },
    { id: 'preview-message-2', taskId: 'preview-task', fromAgentId: 'office-manager', fromName: 'Manager', recipientDepartment: 'QA', body: 'Please verify the settings function.', kind: 'handoff', createdAt: now },
  ],
  runs: [{
    id: 'preview-run',
    taskId: 'preview-task',
    agentId: 'senior-qa',
    harnessId: 'preview-codex',
    status: 'running',
    exitCode: null,
    startedAt: now,
    endedAt: null,
  }],
  layout: { rooms: DEFAULT_ROOMS },
  maxConcurrentRuns: 2,
};

export const previewRunOutput = '> codex exec · QA preview\nChecking the settings function...\n';
