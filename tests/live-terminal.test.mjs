import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createOfficeTestServer } from './vite-office-server.mjs';

test('agent terminals group CLIs by department and retain automatic output without a project folder', async () => {
  const vite = await createOfficeTestServer();
  try {
    const { AgentTerminals, clampDockHeight } = await vite.ssrLoadModule('/src/AgentTerminals.tsx');
    const snapshot = {
      projectPath: null,
      departments: [{ id: 'planning', name: 'Planning' }, { id: 'dev', name: 'Dev' }, { id: 'manager', name: 'Manager' }],
      agents: [
        { id: 'plan', name: 'Senior Planning', department: 'Planning', harnessId: 'cli', role: 'senior' },
        { id: 'dev', name: 'Senior Dev', department: 'Dev', harnessId: 'cli', role: 'senior' },
        { id: 'office-manager', name: 'Manager', department: 'Manager', harnessId: 'cli', role: 'senior' },
      ],
      tasks: [{ id: 'task', title: 'Check the plan', status: 'running', department: 'Manager', updatedAt: '2026-11-27T00:00:00Z' }],
      runs: [{ id: 'run', taskId: 'task', agentId: 'office-manager', status: 'running', startedAt: '2026-11-27T00:00:00Z' }],
    };
    const html = renderToStaticMarkup(createElement(AgentTerminals, {
      snapshot, selectedRunId: 'run', onSelectRun: () => {}, focus: null, visible: true, open: true, onToggle: () => {},
      onCancel: () => {}, outputs: { run: 'Working live' },
    }));
    assert.match(html, /class="agent-terminals-dock"/);
    assert.match(html, /aria-label="Resize agent terminals"/);
    assert.match(html, /aria-label="Departments"/);
    assert.match(html, /aria-label="Minimize agent terminals"/);
    assert.doesNotMatch(html, /class="agent-terminal-toggle"/);
    assert.match(html, /aria-label="Agents in department"/);
    assert.match(html, /Manager/);
    assert.match(html, /<button[^>]*class="selected"[^>]*>Manager<\/button>/);
    assert.doesNotMatch(html, /Senior Planning/);
    assert.doesNotMatch(html, /Senior Dev/);
    assert.match(html, /Interactive CLI/);
    assert.match(html, /Open terminal/);
    assert.match(html, /Working live/);
    assert.doesNotMatch(html, /Choose a project folder before opening/);
    assert.doesNotMatch(html, /terminal-shell/);
    assert.equal(clampDockHeight(500, 620), 400);
    assert.equal(clampDockHeight(100, 620), 220);
  } finally {
    await vite.close();
  }
});
