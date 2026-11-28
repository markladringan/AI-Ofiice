import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

test('office status shows assigned, running, and blocked work without marking other agents busy', async () => {
  const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom' });
  try {
    const { agentWorkStatus, latestAgentRun } = await vite.ssrLoadModule('/src/lib/agent-status.ts');
    const planning = { id: 'planning', department: 'Planning', role: 'senior', harnessId: 'codex' };
    const design = { id: 'design', department: 'Design', role: 'senior', harnessId: 'codex' };
    const task = { id: 'task', department: 'Planning', assignedAgentId: null, status: 'queued', updatedAt: '2026-11-27T00:00:00Z' };
    const snapshot = { agents: [planning, design], tasks: [task], runs: [] };

    assert.equal(agentWorkStatus(planning, snapshot), 'queued');
    assert.equal(agentWorkStatus(design, snapshot), 'idle');

    snapshot.runs = [{ taskId: 'task', agentId: 'planning', status: 'running', startedAt: task.updatedAt }];
    assert.equal(agentWorkStatus(planning, snapshot), 'running');

    task.status = 'blocked';
    snapshot.runs[0].status = 'failed';
    assert.equal(agentWorkStatus(planning, snapshot), 'blocked');
    assert.equal(agentWorkStatus(design, snapshot), 'idle');

    const earlier = { taskId: 'task', agentId: 'planning', status: 'running', startedAt: '2026-11-27T00:00:00Z' };
    const recent = { taskId: 'task2', agentId: 'planning', status: 'done', startedAt: '2026-11-27T01:00:00Z' };
    assert.equal(latestAgentRun('planning', [earlier, recent]), earlier);
    earlier.status = 'done';
    assert.equal(latestAgentRun('planning', [earlier, recent]), recent);
  } finally {
    await vite.close();
  }
});
