import { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal as Xterm } from '@xterm/xterm';
import { ChevronLeft, ChevronRight, RefreshCw, Save, Terminal as TerminalIcon, X } from 'lucide-react';
import { api, type CliAvailability } from './lib/api';
import { isPreviewMode } from './lib/preview';
import type { Agent, Snapshot } from './lib/types';
import { TerminalPane } from './TerminalPane';

interface Session {
  id: string;
  cwd?: string;
  status: 'opening' | 'running' | 'exited' | 'error';
}

const setupGuides = [
  { name: 'Codex', install: 'npm install -g @openai/codex', command: 'codex', url: 'https://learn.chatgpt.com/docs/cli' },
  { name: 'Claude Code', install: 'npm install -g @anthropic-ai/claude-code@latest', command: 'claude', url: 'https://code.claude.com/docs/en/setup' },
  { name: 'OpenCode', install: 'npm install -g @opencode/cli', command: 'opencode', url: 'https://opencode.ai/docs/cli' },
  { name: 'GitHub Copilot', install: 'npm install -g @github/copilot', command: 'copilot', url: 'https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli' },
];

export function SetupWorkspace({ snapshot, visible, onSaveAgent }: {
  snapshot: Snapshot | null;
  visible: boolean;
  onSaveAgent: (agent: Agent, command: string) => Promise<boolean>;
}) {
  const [session, setSession] = useState<Session | null>(null);
  const sessionRef = useRef<Session | null>(null);
  const switching = useRef(false);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [availableClis, setAvailableClis] = useState<CliAvailability[]>([]);
  const [checkingClis, setCheckingClis] = useState(false);
  const [commandDrafts, setCommandDrafts] = useState<Record<string, string>>({});
  const installTrack = useRef<HTMLDivElement>(null);
  const [installNav, setInstallNav] = useState({ back: false, forward: true });
  const terminals = useRef(new Map<string, Xterm>());
  const pending = useRef(new Map<string, Uint8Array[]>());
  const autoStarted = useRef(false);

  const updateSession = useCallback((next: Session | null) => {
    sessionRef.current = next;
    setSession(next);
  }, []);

  const refreshClis = useCallback(async () => {
    if (isPreviewMode) return;
    setCheckingClis(true);
    try { setAvailableClis(await api.listAvailableClis()); }
    catch (cause) { setError(String(cause)); }
    finally { setCheckingClis(false); }
  }, []);

  useEffect(() => {
    if (!visible || isPreviewMode) return;
    void refreshClis();
    const interval = window.setInterval(() => void refreshClis(), 10_000);
    return () => window.clearInterval(interval);
  }, [visible, refreshClis]);

  const updateInstallNav = useCallback(() => {
    const track = installTrack.current;
    if (!track) return;
    setInstallNav({
      back: track.scrollLeft > 1,
      forward: track.scrollLeft + track.clientWidth < track.scrollWidth - 1,
    });
  }, []);

  useEffect(() => {
    if (!visible) return;
    const track = installTrack.current;
    updateInstallNav();
    track?.addEventListener('scroll', updateInstallNav, { passive: true });
    window.addEventListener('resize', updateInstallNav);
    return () => {
      track?.removeEventListener('scroll', updateInstallNav);
      window.removeEventListener('resize', updateInstallNav);
    };
  }, [visible, updateInstallNav]);

  function scrollInstall(direction: number) {
    const track = installTrack.current;
    const card = track?.firstElementChild as HTMLElement | null;
    if (!track || !card) return;
    track.scrollBy({ left: direction * (card.offsetWidth + 10), behavior: 'smooth' });
  }

  const onReady = useCallback((id: string, terminal: Xterm | null) => {
    if (!terminal) { terminals.current.delete(id); return; }
    terminals.current.set(id, terminal);
    for (const bytes of pending.current.get(id) ?? []) terminal.write(bytes);
    pending.current.delete(id);
  }, []);

  useEffect(() => {
    let mounted = true;
    let unlisten: Array<() => void> = [];
    void Promise.all([
      api.subscribeTerminalOutput(({ id, bytes }) => {
        if (sessionRef.current?.id !== id) return;
        const data = Uint8Array.from(bytes);
        const terminal = terminals.current.get(id);
        if (terminal) terminal.write(data);
        else pending.current.set(id, [...(pending.current.get(id) ?? []), data].slice(-100));
      }),
      api.subscribeTerminalExit(({ id, exitCode }) => {
        const current = sessionRef.current;
        if (current?.id !== id) return;
        updateSession({ ...current, status: 'exited' });
        terminals.current.get(id)?.write(`\r\n[CLI exited${exitCode == null ? '' : `: ${exitCode}`}]\r\n`);
      }),
    ]).then((listeners) => {
      if (mounted) { unlisten = listeners; setReady(true); }
      else listeners.forEach((stop) => stop());
    }).catch((cause) => setError(String(cause)));
    return () => { mounted = false; unlisten.forEach((stop) => stop()); };
  }, [updateSession]);

  const start = useCallback(async () => {
    if (!ready || isPreviewMode || switching.current) return;
    switching.current = true;
    setError('');
    try {
      const previous = sessionRef.current;
      if (previous) {
        await api.closeTerminal(previous.id);
        pending.current.delete(previous.id);
        updateSession(null);
      }
      const id = crypto.randomUUID();
      const next: Session = { id, status: 'opening' };
      updateSession(next);
      const cwd = await api.startTerminal(id, null, null, 30, 100);
      const terminal = terminals.current.get(id);
      if (terminal) void api.resizeTerminal(id, terminal.rows, terminal.cols).catch(() => {});
      if (sessionRef.current?.id === id && sessionRef.current.status === 'opening')
        updateSession({ ...next, cwd, status: 'running' });
    } catch (cause) {
      const current = sessionRef.current;
      if (current?.status === 'opening') updateSession({ ...current, status: 'error' });
      setError(String(cause));
      if (current) terminals.current.get(current.id)?.write(`\r\n${String(cause)}\r\n`);
    } finally {
      switching.current = false;
    }
  }, [ready, updateSession]);

  useEffect(() => {
    if (!visible || !ready || autoStarted.current || isPreviewMode) return;
    autoStarted.current = true;
    void start();
  }, [visible, ready, start]);

  async function close() {
    const current = sessionRef.current;
    if (!current || switching.current) return;
    switching.current = true;
    try {
      await api.closeTerminal(current.id);
      pending.current.delete(current.id);
      updateSession(null);
    } catch (cause) {
      setError(String(cause));
    } finally {
      switching.current = false;
    }
  }

  async function saveCommand(agent: Agent, command: string) {
    if (await onSaveAgent(agent, command)) {
      setCommandDrafts((current) => {
        const next = { ...current };
        delete next[agent.id];
        return next;
      });
    }
  }

  return (
    <div className="setup-workspace" style={{ display: visible ? 'flex' : 'none' }}>
      <main className="setup-main">
        <div className="setup-heading">
          <h1>Setup</h1>
          <p>Install and sign in to CLI tools, then set the command each agent uses.</p>
        </div>
        <section className="setup-install">
          <div className="setup-section-heading">
            <div><h2>Install a CLI</h2><p>Copy a command into the terminal below. Shared installs work for every agent and automatic task.</p></div>
            <div className="setup-install-nav">
              <button className="button compact" aria-label="Previous CLI" disabled={!installNav.back} onClick={() => scrollInstall(-1)}><ChevronLeft size={14} /></button>
              <button className="button compact" aria-label="Next CLI" disabled={!installNav.forward} onClick={() => scrollInstall(1)}><ChevronRight size={14} /></button>
              <button className="button compact" onClick={() => void refreshClis()} disabled={checkingClis || isPreviewMode}><RefreshCw size={13} /> Refresh</button>
            </div>
          </div>
          <div className="setup-install-track" ref={installTrack}>
            {setupGuides.map((guide) => {
              const available = availableClis.find((cli) => cli.command === guide.command);
              return <div className="setup-install-card" key={guide.command}>
                <div className="setup-install-title"><strong>{guide.name}</strong><span className={available?.installed ? 'setup-cli-found' : 'setup-cli-missing'}>{available?.installed ? available.source : checkingClis ? 'Checking' : 'Not found'}</span></div>
                <code>{guide.install}</code>
                <div className="setup-install-actions">
                  <button className="button compact" onClick={() => void navigator.clipboard.writeText(guide.install)}>Copy command</button>
                  <a href={guide.url} target="_blank" rel="noreferrer">Setup guide ↗</a>
                </div>
              </div>;
            })}
          </div>
          <p className="hint">Need npm? <a href="https://nodejs.org/en/download" target="_blank" rel="noreferrer">Install Node.js 22 or newer</a>, then reopen Happy Office. Run <code>codex</code>, <code>claude</code>, <code>opencode</code>, or <code>copilot</code> in the terminal to sign in.</p>
        </section>
        <section className="setup-console">
          <div className="setup-console-head">
            <div><strong><TerminalIcon size={16} /> Setup terminal</strong><span>Use this terminal to install and sign in to any CLI.</span></div>
            <div className="setup-console-actions">
              {session && <span className={`setup-session-state ${session.status}`}>{session.status}</span>}
              <button className="button compact" onClick={() => void start()} disabled={!ready || isPreviewMode || session?.status === 'opening'}>{session ? 'Restart terminal' : 'Start terminal'}</button>
              {session && <button className="button compact" onClick={() => void close()} disabled={session.status === 'opening'} title="Close the terminal" aria-label="Close the terminal"><X size={14} /></button>}
            </div>
          </div>
          <div className="terminal-stage">
            {session ? <TerminalPane key={session.id} id={session.id} visible={visible} onReady={onReady} />
              : <div className="terminal-empty"><TerminalIcon size={28} /><strong>One terminal for setup</strong><span>Start it to install CLIs and sign in.</span></div>}
          </div>
          {session?.cwd && <div className="terminal-cwd" title={session.cwd}>Working folder: {session.cwd}</div>}
          {error && <div className="terminal-error" role="alert">{error}</div>}
        </section>
      </main>
      <aside className="setup-agents">
        <h2>Agent commands</h2>
        <p>Set the CLI command for each agent. Open its interactive terminal to type directly, or assign automatic work from Tasks.</p>
        {!snapshot?.agents.length && <p>Hire an agent in Office to set up its command here.</p>}
        {snapshot?.agents.map((agent) => {
          const saved = snapshot.harnesses.find((harness) => harness.id === agent.harnessId)?.command ?? '';
          const draft = commandDrafts[agent.id] ?? saved;
          return <form className="setup-agent-card" key={agent.id} onSubmit={(event) => { event.preventDefault(); void saveCommand(agent, draft.trim()); }}>
            <div className="setup-agent-title"><strong>{agent.name}</strong><span>{agent.department} · {agent.department.toLowerCase() === 'manager' && agent.role === 'senior' ? 'manager' : agent.role}</span></div>
            <label className="field">CLI command
              <input type="text" value={draft} onChange={(event) => setCommandDrafts((current) => ({ ...current, [agent.id]: event.target.value }))} placeholder="e.g. codex" aria-label={`${agent.name} CLI command`} />
            </label>
            <button className="button compact" type="submit" disabled={isPreviewMode || draft.trim() === saved}><Save size={13} /> Save command</button>
          </form>;
        })}
      </aside>
    </div>
  );
}
