import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Terminal as Xterm } from '@xterm/xterm';
import { ChevronDown, ChevronUp, Square, Terminal as TerminalIcon, X } from 'lucide-react';
import { api } from './lib/api';
import { agentWorkStatus, latestAgentRun } from './lib/agent-status';
import { isPreviewMode } from './lib/preview';
import type { Agent, Snapshot } from './lib/types';
import { TerminalPane } from './TerminalPane';

interface Session {
  id: string;
  cwd?: string;
  status: 'opening' | 'running' | 'exited' | 'error';
}

export function clampDockHeight(height: number, areaHeight: number) {
  return Math.max(220, Math.min(height, Math.max(220, areaHeight - 220)));
}

export function AgentTerminals({ snapshot, visible, open, onToggle, focus, selectedRunId, onSelectRun, outputs, onStopTask }: {
  snapshot: Snapshot | null;
  visible: boolean;
  open: boolean;
  onToggle: () => void;
  focus: { agentId: string; key: string } | null;
  selectedRunId: string | null;
  onSelectRun: (id: string | null) => void;
  outputs: Record<string, string>;
  onStopTask: (taskId: string) => void;
}) {
  const [departmentId, setDepartmentId] = useState<string | null>(null);
  const [agentId, setAgentId] = useState<string | null>(null);
  const [mode, setMode] = useState<'cli' | 'task'>('cli');
  const [sessions, setSessions] = useState<Record<string, Session>>({});
  const sessionsRef = useRef<Record<string, Session>>({});
  const busy = useRef(new Set<string>());
  const terminals = useRef(new Map<string, Xterm>());
  const pending = useRef(new Map<string, Uint8Array[]>());
  const lastFocus = useRef<string | null>(null);
  const outputRef = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [height, setHeight] = useState(390);
  const dockRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointerId: number; y: number; height: number; area: number } | null>(null);

  const departments = useMemo(() => [...(snapshot?.departments ?? [])].sort((a, b) =>
    Number(b.name.toLowerCase() === 'manager') - Number(a.name.toLowerCase() === 'manager')), [snapshot?.departments]);
  const department = departments.find((item) => item.id === departmentId) ?? departments[0];
  const members = snapshot?.agents.filter((item) => item.department.toLowerCase() === department?.name.toLowerCase()) ?? [];
  const agent = members.find((item) => item.id === agentId) ?? members[0];
  const session = agent && sessions[agent.id];
  const run = agent ? latestAgentRun(agent.id, snapshot?.runs ?? []) : undefined;
  const task = snapshot?.tasks.find((item) => item.id === run?.taskId);
  const output = outputs[run?.id ?? ''] ?? '';

  const updateSession = useCallback((id: string, next: Session | null) => {
    const current = { ...sessionsRef.current };
    if (next) current[id] = next;
    else delete current[id];
    sessionsRef.current = current;
    setSessions(current);
  }, []);

  const onReady = useCallback((id: string, terminal: Xterm | null) => {
    if (!terminal) { terminals.current.delete(id); return; }
    terminals.current.set(id, terminal);
    for (const bytes of pending.current.get(id) ?? []) terminal.write(bytes);
    pending.current.delete(id);
  }, []);

  useEffect(() => {
    if (!focus || focus.key === lastFocus.current) return;
    const target = snapshot?.agents.find((item) => item.id === focus.agentId);
    const targetDepartment = departments.find((item) => item.name.toLowerCase() === target?.department.toLowerCase());
    if (!target || !targetDepartment) return;
    lastFocus.current = focus.key;
    setDepartmentId(targetDepartment.id);
    setAgentId(target.id);
    const latest = latestAgentRun(target.id, snapshot?.runs ?? []);
    setMode(latest && ['running', 'starting', 'queued'].includes(latest.status) ? 'task' : 'cli');
  }, [focus, snapshot?.agents, snapshot?.runs, departments]);

  useEffect(() => {
    let mounted = true;
    let listeners: Array<() => void> = [];
    void Promise.all([
      api.subscribeTerminalOutput(({ id, bytes }) => {
        if (!Object.values(sessionsRef.current).some((item) => item.id === id)) return;
        const data = Uint8Array.from(bytes);
        const terminal = terminals.current.get(id);
        if (terminal) terminal.write(data);
        else pending.current.set(id, [...(pending.current.get(id) ?? []), data].slice(-100));
      }),
      api.subscribeTerminalExit(({ id, exitCode }) => {
        const owner = Object.entries(sessionsRef.current).find(([, item]) => item.id === id);
        if (!owner) return;
        updateSession(owner[0], { ...owner[1], status: 'exited' });
        terminals.current.get(id)?.write(`\r\n[CLI exited${exitCode == null ? '' : `: ${exitCode}`}]\r\n`);
      }),
    ]).then((stops) => {
      if (mounted) { listeners = stops; setReady(true); }
      else stops.forEach((stop) => stop());
    }).catch((cause) => setErrors((current) => ({ ...current, general: String(cause) })));
    return () => { mounted = false; listeners.forEach((stop) => stop()); };
  }, [updateSession]);

  useEffect(() => {
    if (!visible || !open || mode !== 'task') return;
    const id = run?.id ?? null;
    if (id !== selectedRunId) onSelectRun(id);
  }, [visible, open, mode, run?.id, selectedRunId, onSelectRun]);

  useEffect(() => {
    if (visible && open && mode === 'task' && outputRef.current)
      outputRef.current.scrollTop = outputRef.current.scrollHeight;
  }, [visible, open, mode, run?.id, output]);

  async function start(selected: Agent) {
    if (!ready || isPreviewMode || busy.current.has(selected.id) || !selected.harnessId) return;
    busy.current.add(selected.id);
    setErrors((current) => ({ ...current, [selected.id]: '' }));
    try {
      const previous = sessionsRef.current[selected.id];
      if (previous) {
        await api.closeTerminal(previous.id);
        pending.current.delete(previous.id);
        updateSession(selected.id, null);
      }
      const id = crypto.randomUUID();
      const next: Session = { id, status: 'opening' };
      updateSession(selected.id, next);
      const cwd = await api.startTerminal(id, selected.id, null, 30, 100);
      const terminal = terminals.current.get(id);
      if (terminal) void api.resizeTerminal(id, terminal.rows, terminal.cols).catch(() => {});
      if (sessionsRef.current[selected.id]?.id === id && sessionsRef.current[selected.id].status === 'opening')
        updateSession(selected.id, { ...next, cwd, status: 'running' });
    } catch (cause) {
      const current = sessionsRef.current[selected.id];
      if (current?.status === 'opening') updateSession(selected.id, { ...current, status: 'error' });
      setErrors((errors) => ({ ...errors, [selected.id]: String(cause) }));
    } finally {
      busy.current.delete(selected.id);
    }
  }

  async function close(selected: Agent) {
    const current = sessionsRef.current[selected.id];
    if (!current || busy.current.has(selected.id)) return;
    busy.current.add(selected.id);
    try {
      await api.closeTerminal(current.id);
      pending.current.delete(current.id);
      updateSession(selected.id, null);
    } catch (cause) {
      setErrors((errors) => ({ ...errors, [selected.id]: String(cause) }));
    } finally {
      busy.current.delete(selected.id);
    }
  }

  return <div ref={dockRef} className="agent-terminals-dock" style={{ display: visible ? 'flex' : 'none', height: open ? height : 38 }}>
    <div className="agent-terminal-resize" role="separator" aria-label="Resize agent terminals" aria-orientation="horizontal"
      aria-valuemin={220} aria-valuenow={height} tabIndex={open ? 0 : -1} title="Drag to resize terminals"
      style={{ display: open ? 'block' : 'none' }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        drag.current = { pointerId: event.pointerId, y: event.clientY, height, area: dockRef.current?.parentElement?.clientHeight ?? window.innerHeight };
        event.currentTarget.setPointerCapture(event.pointerId);
        event.preventDefault();
      }}
      onPointerMove={(event) => {
        if (drag.current?.pointerId === event.pointerId)
          setHeight(clampDockHeight(drag.current.height + drag.current.y - event.clientY, drag.current.area));
      }}
      onPointerUp={(event) => {
        if (drag.current?.pointerId === event.pointerId) {
          drag.current = null;
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      }}
      onPointerCancel={() => { drag.current = null; }}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        event.preventDefault();
        setHeight((current) => clampDockHeight(current + (event.key === 'ArrowUp' ? 20 : -20), dockRef.current?.parentElement?.clientHeight ?? window.innerHeight));
      }} />
    <div className="terminal-departments" aria-label="Departments" title={open ? 'Click to minimize agent terminals' : 'Click to open agent terminals'}
      onClick={onToggle}>
      {departments.map((item) => <button type="button" key={item.id} className={department?.id === item.id ? 'selected' : ''}
        aria-pressed={department?.id === item.id} onClick={(event) => { event.stopPropagation(); setDepartmentId(item.id); setAgentId(null); setMode('cli'); if (!open) onToggle(); }}>{item.name}</button>)}
      <button type="button" className="agent-terminal-collapse" onClick={(event) => { event.stopPropagation(); onToggle(); }} aria-expanded={open}
        aria-label={open ? 'Minimize agent terminals' : 'Expand agent terminals'}
        title={open ? 'Minimize agent terminals' : 'Expand agent terminals'}>
        {open ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
      </button>
    </div>
    <section className="agent-terminal-card" style={{ display: open ? 'flex' : 'none' }}>
      <div className="terminal-agents" aria-label="Agents in department">
        {members.map((item) => {
          const status = snapshot ? agentWorkStatus(item, snapshot) : 'idle';
          return <button type="button" key={item.id} className={agent?.id === item.id ? 'selected' : ''}
            aria-pressed={agent?.id === item.id} onClick={() => {
              setAgentId(item.id);
              const latest = latestAgentRun(item.id, snapshot?.runs ?? []);
              setMode(latest && ['running', 'starting', 'queued'].includes(latest.status) ? 'task' : 'cli');
            }}>
            {item.name} <span className={`terminal-agent-state ${status}`}>{status === 'queued' ? 'Waiting' : status}</span>
          </button>;
        })}
        {!members.length && <span className="terminal-tab-empty">No agents in this department</span>}
      </div>
      <div className="agent-terminal-toolbar">
        <div className="agent-terminal-modes">
          <button type="button" className={mode === 'cli' ? 'selected' : ''} aria-pressed={mode === 'cli'} onClick={() => setMode('cli')}>Interactive CLI</button>
          <button type="button" className={mode === 'task' ? 'selected' : ''} aria-pressed={mode === 'task'} onClick={() => setMode('task')}>Automatic task output{run && ['running', 'starting'].includes(run.status) ? ' · live' : ''}</button>
        </div>
        {mode === 'cli' && agent && <div className="agent-terminal-actions">
          {session && <span className={`setup-session-state ${session.status}`}>{session.status}</span>}
          <button type="button" className="button compact" disabled={!ready || isPreviewMode || !agent.harnessId || session?.status === 'opening'}
            onClick={() => void start(agent)}>{session ? 'Restart terminal' : 'Open terminal'}</button>
          {session && <button type="button" className="button compact" disabled={session.status === 'opening'}
            onClick={() => void close(agent)} aria-label={`Close ${agent.name} terminal`} title="Close terminal"><X size={14} /></button>}
        </div>}
        {mode === 'task' && task && ['running', 'queued'].includes(task.status) &&
          <button type="button" className="button danger compact" disabled={isPreviewMode}
            onClick={() => onStopTask(task.id)}><Square size={12} /> Stop task</button>}
      </div>
      <div className="terminal-stage" style={{ display: mode === 'cli' ? 'block' : 'none' }}>
        {Object.entries(sessions).map(([ownerId, item]) => <TerminalPane key={item.id} id={item.id}
          visible={visible && open && mode === 'cli' && ownerId === agent?.id} onReady={onReady} />)}
        {!session && <div className="terminal-empty"><TerminalIcon size={28} /><strong>{agent ? 'Open this agent’s terminal' : 'Choose an agent'}</strong><span>{agent?.harnessId ? 'Type to the agent and respond to its permission prompts here.' : agent ? 'Set this agent’s CLI command in Setup first.' : 'Select a department and agent above.'}</span></div>}
      </div>
      <div className="terminal-content" ref={outputRef} role="log" aria-label={agent ? `${agent.name} automatic task output` : 'Automatic task output'}
        style={{ display: mode === 'task' ? 'block' : 'none' }}>
        {run ? `${task?.title ?? 'Task'} · ${run.status}\n\n${output || 'Waiting for CLI output…'}` : 'No automatic task output for this agent yet.'}
      </div>
      {mode === 'cli' && session?.cwd && <div className="terminal-cwd" title={session.cwd}>Working folder: {session.cwd}</div>}
      {(errors[agent?.id ?? ''] || errors.general) && <div className="terminal-error" role="alert">{errors[agent?.id ?? ''] || errors.general}</div>}
    </section>
  </div>;
}
