import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createOfficeTestServer } from './vite-office-server.mjs';

test('Setup has one terminal and plain command inputs without agent launch controls', async () => {
  const vite = await createOfficeTestServer();
  try {
    const { SetupWorkspace } = await vite.ssrLoadModule('/src/SetupWorkspace.tsx');
    const snapshot = {
      agents: [{ id: 'planning', name: 'Senior Planning', department: 'Planning', role: 'senior', harnessId: 'codex', managerId: null }],
      harnesses: [{ id: 'codex', command: 'codex' }],
    };
    const html = renderToStaticMarkup(createElement(SetupWorkspace, {
      snapshot, visible: true, onSaveAgent: async () => true,
    }));
    assert.equal((html.match(/class="terminal-stage"/g) ?? []).length, 1);
    assert.match(html, /<input type="text"[^>]*value="codex"/);
    assert.match(html, /GitHub Copilot/);
    assert.match(html, /@github\/copilot/);
    assert.match(html, /aria-label="Next CLI"/);
    assert.doesNotMatch(html, /<datalist|Open CLI|terminal-session-tab/);
  } finally {
    await vite.close();
  }
});
