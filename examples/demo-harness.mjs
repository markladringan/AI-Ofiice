#!/usr/bin/env node

// A deterministic CLI for exercising the office workflow without model calls.
// It records a temporary marker when Dev runs so the next QA pass can succeed.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const stateDirectory = join(tmpdir(), 'pixel-ai-office-demo-harness');

if (process.argv.includes('--reset')) {
  rmSync(stateDirectory, { recursive: true, force: true });
  process.stdout.write('Demo harness state reset.\n');
  process.exit(0);
}

const arguments_ = process.argv.slice(2);
const prompt = arguments_.length > 0
  ? arguments_.join(' ')
  : await (async () => {
      let text = '';
      for await (const chunk of process.stdin) text += chunk;
      return text;
    })();

const role = prompt.match(/^ROLE:\s*(.+)$/im)?.[1]?.trim().toUpperCase() ?? '';
const taskId = prompt.match(/^TASK ID:\s*([\w-]+)$/im)?.[1]
  ?? createHash('sha256').update(prompt).digest('hex').slice(0, 24);
const marker = join(stateDirectory, `${taskId}.dev-ran`);

const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const report = (message) => process.stdout.write(`[demo] ${message}\n`);

report(`Task ${taskId}, ${role || 'unknown role'}`);
await pause(250);

if (role === 'PLANNING') {
  const task = prompt.match(/^TASK:\s*(.+)$/im)?.[1] ?? prompt;
  const department = /\b(check|test|verify|review|inspect|qa)\b/i.test(task)
    ? 'QA'
    : 'Dev';
  report(`Routing this task to ${department}.`);
  process.stdout.write(`${JSON.stringify({ department, reason: 'Demo routing based on task wording.' })}\n`);
} else if (role.startsWith('SENIOR ')) {
  report('Delegating this assignment.');
  process.stdout.write(`${JSON.stringify({ instruction: 'Complete the assigned work and report the result.' })}\n`);
} else if (role === 'QA WORKER') {
  report('Checking the task against the acceptance criteria.');
  await pause(300);
  const result = existsSync(marker)
    ? { result: 'pass', summary: 'Demo verification passed after the Dev handoff.' }
    : {
        result: 'fail',
        summary: 'Demo verification found a problem.',
        issue: 'Demo issue for Dev to resolve. The demo harness does not inspect application code.',
      };
  process.stdout.write(`${JSON.stringify(result)}\n`);
} else if (role === 'DEV WORKER') {
  report('Working on the reported demo issue.');
  await pause(300);
  mkdirSync(stateDirectory, { recursive: true });
  writeFileSync(marker, new Date().toISOString());
  process.stdout.write(`${JSON.stringify({ result: 'done', summary: 'Demo handoff completed. No project files were edited.' })}\n`);
} else {
  process.stderr.write('Demo harness received an unsupported role.\n');
  process.exitCode = 2;
}
