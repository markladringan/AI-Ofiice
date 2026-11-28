import { useEffect, useRef } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal as Xterm } from '@xterm/xterm';
import { api } from './lib/api';
import '@xterm/xterm/css/xterm.css';

export function TerminalPane({ id, visible, onReady }: {
  id: string;
  visible: boolean;
  onReady: (id: string, terminal: Xterm | null) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<Xterm | null>(null);
  const fitAddon = useRef<FitAddon | null>(null);

  useEffect(() => {
    if (!host.current) return;
    const instance = new Xterm({ cursorBlink: true, fontFamily: 'Cascadia Code, Consolas, monospace', fontSize: 13, theme: { background: '#182129', foreground: '#e8eee9', cursor: '#82d7c2' }, scrollback: 5000 });
    const fit = new FitAddon();
    instance.loadAddon(fit);
    instance.open(host.current);
    terminal.current = instance;
    fitAddon.current = fit;
    onReady(id, instance);
    const input = instance.onData((data) => { void api.writeTerminal(id, data).catch(() => {}); });
    const observer = new ResizeObserver(() => {
      if (!host.current?.clientWidth || !host.current?.clientHeight) return;
      fit.fit();
      void api.resizeTerminal(id, instance.rows, instance.cols).catch(() => {});
    });
    observer.observe(host.current);
    return () => { observer.disconnect(); input.dispose(); onReady(id, null); instance.dispose(); };
  }, [id, onReady]);

  useEffect(() => {
    if (!visible) return;
    requestAnimationFrame(() => { fitAddon.current?.fit(); terminal.current?.focus(); });
  }, [visible]);

  return <div ref={host} className="interactive-terminal" style={{ display: visible ? 'block' : 'none' }} />;
}
