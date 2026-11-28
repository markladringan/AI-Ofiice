import type { Agent, Run, Snapshot, Task } from './types';

export type AgentWorkStatus = 'idle' | 'queued' | 'running' | 'blocked';

export function latestAgentRun(agentId: string, runs: Run[]): Run | undefined {
  const priority = (run: Run) => run.status === 'running' || run.status === 'starting' ? 2 : run.status === 'queued' ? 1 : 0;
  return runs.filter((run) => run.agentId === agentId)
    .sort((a, b) => priority(b) - priority(a) || b.startedAt.localeCompare(a.startedAt))[0];
}

function responsibleAgent(task: Task, snapshot: Snapshot): string | undefined {
  const latestRun = snapshot.runs.filter((run) => run.taskId === task.id)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  if ((task.status === 'blocked' || task.status === 'interrupted') && latestRun) return latestRun.agentId;

  const department = task.department ?? 'Manager';
  const assigned = snapshot.agents.find((agent) => agent.id === task.assignedAgentId);
  if (assigned?.department.toLowerCase() === department.toLowerCase()) return assigned.id;

  const team = snapshot.agents.filter((agent) => agent.department.toLowerCase() === department.toLowerCase());
  return (team.find((agent) => agent.role === 'senior' && agent.harnessId)
    ?? team.find((agent) => agent.harnessId)
    ?? team.find((agent) => agent.role === 'senior')
    ?? team[0])?.id;
}

export function agentWorkStatus(agent: Agent, snapshot: Snapshot): AgentWorkStatus {
  const runs = snapshot.runs.filter((run) => run.agentId === agent.id);
  if (runs.some((run) => run.status === 'running' || run.status === 'starting')) return 'running';
  if (runs.some((run) => run.status === 'queued')) return 'queued';

  const task = [...snapshot.tasks]
    .filter((item) => ['new', 'queued', 'running', 'blocked', 'interrupted'].includes(item.status))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .find((item) => !snapshot.runs.some((run) => run.taskId === item.id && ['running', 'starting', 'queued'].includes(run.status))
      && responsibleAgent(item, snapshot) === agent.id);
  return task ? (task.status === 'blocked' || task.status === 'interrupted' ? 'blocked' : 'queued') : 'idle';
}
