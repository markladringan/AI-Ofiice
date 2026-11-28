import { createServer } from 'vite';

export function createOfficeTestServer() {
  return createServer({
    server: { middlewareMode: true, hmr: false }, appType: 'custom',
    plugins: [{
      name: 'stub-terminal-for-server-render', enforce: 'pre',
      resolveId(id) { return id === './TerminalPane' ? '\0office-test-terminal-pane' : null; },
      load(id) { return id === '\0office-test-terminal-pane' ? 'export function TerminalPane() { return null }' : null; },
    }],
  });
}
