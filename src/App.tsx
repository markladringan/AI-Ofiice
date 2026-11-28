import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  BrainCircuit,
  Building2,
  Check,
  CircleHelp,
  FilePlus2,
  Folder,
  LayoutGrid,
  ListTodo,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  Plus,
  Save,
  Send,
  Square,
  Terminal,
  Trash2,
  Upload,
  Users,
  X,
} from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { api } from "./lib/api";
import { agentWorkStatus } from "./lib/agent-status";
import { isPreviewMode } from "./lib/preview";
import type {
  AgentInput,
  BrainDocInput,
  OfficeRoom,
  Run,
  Snapshot,
} from "./lib/types";
import { DEFAULT_ROOMS, STARTER_GRID_COLUMNS, WALL_LAYOUTS, gridRooms, makeDepartmentRoom, nextGridCell, roomWallLayout } from "./office/layout";
import type { WallLayout } from "./office/layout";
import { ModularOffice } from "./office/ModularOffice";
import { agentSpriteStyle } from "./office/sprites";
import { SetupWorkspace } from "./SetupWorkspace";
import { AgentTerminals } from "./AgentTerminals";
import type { OfficeAgent, OfficeGridSize } from "./office/scene-types";
import "./App.css";

type View = "office" | "tasks" | "brain" | "setup" | "build";
const NEW_TASK = "__new_task__";
type Action = (action: () => Promise<unknown>) => Promise<boolean>;

const navItems = [
  { id: "office", label: "Office", Icon: Building2 },
  { id: "tasks", label: "Tasks", Icon: ListTodo },
  { id: "brain", label: "Brain", Icon: BrainCircuit },
  { id: "setup", label: "Setup", Icon: Terminal },
  { id: "build", label: "Build Office", Icon: LayoutGrid },
] as const;

function formatTime(value?: string | null) {
  if (!value) return "";
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? "" : parsed.toLocaleString();
}

function titleCase(value: string) {
  return value
    .replaceAll("_", " ")
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

function isActive(run: Run) {
  return run.status === "running" || run.status === "starting";
}

function isPending(run: Run) {
  return isActive(run) || run.status === "queued";
}

function runsForTask(snapshot: Snapshot | null, taskId: string) {
  return snapshot?.runs.filter((run) => run.taskId === taskId) ?? [];
}

function AddAgentDialog({
  snapshot,
  onClose,
  onSave,
}: {
  snapshot: Snapshot;
  onClose: () => void;
  onSave: (input: AgentInput) => Promise<boolean>;
}) {
  const departments = snapshot.departments.length
    ? snapshot.departments
    : [
        { id: "planning", name: "Planning" },
        { id: "dev", name: "Dev" },
        { id: "qa", name: "QA" },
        { id: "design", name: "Design" },
      ];
  const [name, setName] = useState("");
  const [department, setDepartment] = useState(
    departments[0]?.name ?? "Planning",
  );
  const [role, setRole] = useState<"senior" | "worker">("worker");
  const [cliCommand, setCliCommand] = useState("");
  const [managerId, setManagerId] = useState("");
  const [saving, setSaving] = useState(false);
  const managers = snapshot.agents.filter(
    (agent) =>
      agent.role === "senior" &&
      agent.department.toLowerCase() === department.toLowerCase(),
  );

  async function save() {
    if (!name.trim()) return;
    setSaving(true);
    try {
      const saved = await onSave({
        name: name.trim(),
        department,
        role,
        harnessId: null,
        cliCommand: cliCommand.trim(),
        managerId: role === "worker" ? managerId || null : null,
      });
      if (saved) onClose();
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label="Hire agent"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <h2>Hire an agent</h2>
        <p>
          Choose a department and position. You can set the CLI command now or later. Workers can report to
          a senior in their department.
        </p>
        <label className="field">
          Name
          <input
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="e.g. UI Developer"
          />
        </label>
        <div className="form-grid">
          <label className="field">
            Department
            <select
              value={department}
              onChange={(event) => {
                setDepartment(event.target.value);
                setManagerId("");
              }}
            >
              {departments.map((item) => (
                <option key={item.id} value={item.name}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Position
            <select
              value={role}
              onChange={(event) =>
                setRole(event.target.value as "senior" | "worker")
              }
            >
              <option value="worker">Worker</option>
              <option value="senior">Senior</option>
            </select>
          </label>
          <label className="field wide">
            CLI command
            <input value={cliCommand} onChange={(event) => setCliCommand(event.target.value)} placeholder="Set your command, e.g. codex" />
          </label>
          {role === "worker" && managers.length > 0 && (
            <label className="field wide">
              Reports to
              <select
                value={managerId}
                onChange={(event) => setManagerId(event.target.value)}
              >
                <option value="">No manager yet</option>
                {managers.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        <div className="modal-actions">
          <button className="button" onClick={onClose}>
            Cancel
          </button>
          <button
            className="button primary"
            disabled={saving || !name.trim()}
            onClick={save}
          >
            <Plus size={14} /> Hire agent
          </button>
        </div>
      </div>
    </div>
  );
}

function AgentSidebar({
  snapshot,
  selectedAgentId,
  onHire,
  onShowTerminal,
  onRemove,
}: {
  snapshot: Snapshot;
  selectedAgentId: string | null;
  onHire: () => void;
  onShowTerminal: (agentId: string) => void;
  onRemove: (id: string) => void;
}) {
  const departments = [
    ...new Set(snapshot.agents.map((agent) => agent.department)),
  ].sort((a, b) => Number(b.toLowerCase() === "manager") - Number(a.toLowerCase() === "manager"));
  const [collapsed, setCollapsed] = useState(false);

  return (
    <aside className={`workspace-side office-agents${collapsed ? " collapsed" : ""}`}>
      <section className="side-section">
        <h2 className="side-header">
          <Users size={18} /> Agents{" "}
          <span className="muted small">({snapshot.agents.length})</span>
          <button type="button" className="agent-panel-toggle" onClick={() => setCollapsed((value) => !value)}
            aria-label={collapsed ? "Expand agents" : "Minimize agents"} aria-expanded={!collapsed}>
            {collapsed ? "+" : "−"}
          </button>
        </h2>
        <button className="button primary side-action" onClick={onHire}>
          <Plus size={15} /> Hire agent
        </button>
        {departments.length === 0 && (
          <p className="muted small">
            Hire a manager, then add seniors or workers to your
            departments.
          </p>
        )}
        {departments.map((department) => (
          <div key={department}>
            <div className="side-subhead">{department}</div>
            {snapshot.agents
              .filter((agent) => agent.department === department)
              .sort((a, b) =>
                a.role === b.role
                  ? a.name.localeCompare(b.name)
                  : a.role === "senior"
                    ? -1
                    : 1,
              )
              .map((agent) => {
                const status = agentWorkStatus(agent, snapshot);
                return (
                  <div
                    key={agent.id}
                    className={`agent-row ${selectedAgentId === agent.id ? "selected" : ""}`}
                  >
                    <button type="button" className="agent-row-open" aria-label={`Open ${agent.name} live terminal`}
                      onClick={() => onShowTerminal(agent.id)}>
                      <span className="agent-avatar">
                        <span
                          className="agent-avatar-pixel"
                          style={agentSpriteStyle(snapshot.agents.findIndex((item) => item.id === agent.id))}
                        />
                      </span>
                      <span>
                        <strong>{agent.name}</strong>
                        <small>
                          {agent.department.toLowerCase() === "manager" && agent.role === "senior" ? "Manager" : agent.role === "senior" ? "Senior" : "Worker"} ·{" "}
                          {status === "queued"
                            ? "Waiting"
                            : status === "running"
                              ? "Running"
                              : status === "blocked"
                                ? "Blocked"
                                : "Idle"}
                        </small>
                      </span>
                      <span
                        className={`agent-dot ${status === "queued" ? "waiting" : status === "running" ? "live" : status === "blocked" ? "blocked" : ""}`}
                      />
                    </button>
                    <button type="button" className="agent-row-delete" title={`Delete ${agent.name}`}
                      aria-label={`Delete ${agent.name}`} disabled={isPreviewMode} onClick={() => onRemove(agent.id)}>
                      <Trash2 size={14} />
                    </button>
                  </div>
                );
              })}
          </div>
        ))}
      </section>
    </aside>
  );
}

function TasksView({
  snapshot,
  selectedTaskId,
  setSelectedTaskId,
  onDeleteTask,
  act,
}: {
  snapshot: Snapshot;
  selectedTaskId: string | null;
  setSelectedTaskId: (id: string | null) => void;
  onDeleteTask: (id: string) => Promise<boolean>;
  act: Action;
}) {
  const [text, setText] = useState("");
  const [target, setTarget] = useState("auto");
  const targetDepartmentId = target.startsWith("department:") ? target.slice(11) : "";
  const targetAgentId = target.startsWith("agent:") ? target.slice(6) : "";
  const [sending, setSending] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const selected = snapshot.tasks.find((task) => task.id === selectedTaskId);
  const selectedOwner = snapshot.departments.find((department) => department.id === selected?.ownerDepartmentId)?.name ?? selected?.department;
  const selectedAgent = snapshot.agents.find((agent) => agent.id === selected?.assignedAgentId);
  const targetDepartment = snapshot.departments.find((department) => department.id === targetDepartmentId);
  const targetAgent = snapshot.agents.find((agent) => agent.id === targetAgentId);
  const tasks = [...snapshot.tasks].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
  const messages = snapshot.messages
    .filter((message) => message.taskId === selectedTaskId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const managerAgent = snapshot.agents.find((agent) => agent.id === "office-manager" && agent.department.toLowerCase() === "manager" && agent.role === "senior")
    ?? snapshot.agents.find((agent) => agent.department.toLowerCase() === "manager" && agent.role === "senior");
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ block: "end" });
  }, [selectedTaskId, messages.length]);

  async function send() {
    const trimmed = text.trim();
    if (!trimmed) return;
    setSending(true);
    try {
      const sent = await act(() =>
        selected
          ? api.sendTaskMessage(selected.id, trimmed)
          : api.submitTask(trimmed, targetDepartmentId || null, targetAgentId || null),
      );
      if (sent) {
        if (!selected) setSelectedTaskId(null);
        setText("");
      }
    } finally {
      setSending(false);
    }
  }

  async function removeTask() {
    if (!selected || !window.confirm(`${selected.status === "running" || selected.status === "queued" ? "Stop and delete" : "Delete"} "${selected.title}" and its chat and run history? Any task worktree will stay on disk.`)) return;
    if (await onDeleteTask(selected.id)) setText("");
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Tasks</h1>
          <p>Tell Manager what needs doing. Manager assigns departments, or you can choose a department or agent directly.</p>
        </div>
        <button
          className="button primary"
          onClick={() => {
            setSelectedTaskId(NEW_TASK);
            setText("");
          }}
        >
          <Plus size={15} /> New task
        </button>
      </div>
      {!selected && target === "auto" && !managerAgent?.harnessId && (
        <div className="setup-note">
          Set Manager's CLI command in Setup to coordinate tasks, or choose a department below.
        </div>
      )}
      {!selected && targetDepartment && !snapshot.agents.some((agent) => agent.department.toLowerCase() === targetDepartment.name.toLowerCase() && agent.harnessId) && (
        <div className="setup-note">Set a CLI command for a {targetDepartment.name} agent in Office before running this department's tasks.</div>
      )}
      {!selected && targetAgent && !targetAgent.harnessId && (
        <div className="setup-note">Set a CLI command for {targetAgent.name} in Office before assigning a task.</div>
      )}
      <label className="field run-limit-field">
        Maximum active task runs
        <select value={snapshot.maxConcurrentRuns} onChange={(event) => act(() => api.setMaxConcurrentRuns(Number(event.target.value)))}>
          {[1, 2, 3, 4].map((limit) => <option key={limit} value={limit}>{limit}</option>)}
        </select>
      </label>
      <div className="task-layout">
        <div className="panel task-list">
          {tasks.length === 0 && (
            <div className="panel-pad muted small">
              Your tasks will appear here.
            </div>
          )}
          {tasks.map((task) => (
            <button
              key={task.id}
              className={`task-item ${selectedTaskId === task.id ? "selected" : ""}`}
              onClick={() => {
                setSelectedTaskId(task.id);
                setText("");
              }}
            >
              <strong>{task.title}</strong>
              <span>
                {snapshot.agents.find((agent) => agent.id === task.assignedAgentId)?.name ?? snapshot.departments.find((department) => department.id === task.ownerDepartmentId)?.name ?? task.department ?? "Manager"} · {titleCase(task.status)} ·{" "}
                {formatTime(task.updatedAt)}
              </span>
            </button>
          ))}
        </div>
        <div className="panel task-chat">
          {selected ? (
            <>
              <div className="task-chat-head">
                <MessageSquare size={17} />
                <strong>{selected.title}</strong>
                <span className={`status ${selected.status}`}>
                  {titleCase(selected.status)}
                </span>
                {selectedOwner && <span className="status">{selectedOwner}</span>}
                {selectedAgent && <span className="status">Agent: {selectedAgent.name}</span>}
                {selected.department && selected.department !== selectedOwner && <span className="status">Now: {selected.department}</span>}
                {selected.status !== "running" &&
                  selected.status !== "queued" &&
                  !runsForTask(snapshot, selected.id).some(isPending) && (
                    <button
                      className="button compact"
                      onClick={() => act(() => api.startTask(selected.id))}
                    >
                      <Play size={13} /> Run
                    </button>
                  )}
                {(selected.status === "running" || selected.status === "queued") && (
                  <button
                    className="button compact danger"
                    disabled={isPreviewMode}
                    onClick={() => act(() => api.stopTask(selected.id))}
                  >
                    <Square size={13} /> Stop task
                  </button>
                )}
                <button
                  className="button compact danger"
                  title="Delete task, chat, and run history"
                  disabled={isPreviewMode}
                  onClick={() => void removeTask()}
                >
                  <Trash2 size={13} /> Delete task
                </button>
              </div>
              <div className="task-messages">
                {messages.length === 0 && (
                  <div className="muted small">
                    The department is preparing this task. Messages and handoffs will
                    appear here.
                  </div>
                )}
                {messages.map((message) => (
                  <div
                    className={`message ${message.fromAgentId ? "" : "user"}`}
                    key={message.id}
                  >
                    <div className="meta">
                      <span>
                        {message.fromName}
                        {message.recipientDepartment
                          ? ` → ${message.recipientDepartment}`
                          : ""}
                      </span>
                      <span>{formatTime(message.createdAt)}</span>
                    </div>
                    {message.body}
                  </div>
                ))}
                <div ref={messagesEndRef} />
              </div>
            </>
          ) : (
            <div className="task-empty">
              <div>
                <MessageSquare size={28} color="#72dcca" />
                <strong>What should the office do?</strong>
                <p>Describe the work for Manager, or choose a department or agent directly.</p>
              </div>
            </div>
          )}
          {!selected && <div className="task-target"><label className="field">Assign to
            <select value={target} onChange={(event) => setTarget(event.target.value)}>
              <option value="auto">Ask Manager to coordinate</option>
              <optgroup label="Departments">
                {snapshot.departments.map((department) => <option key={department.id} value={`department:${department.id}`}>{department.name}</option>)}
              </optgroup>
              <optgroup label="Individual agents">
                {snapshot.agents.map((agent) => <option key={agent.id} value={`agent:${agent.id}`}>{agent.department} · {agent.name}</option>)}
              </optgroup>
            </select>
          </label></div>}
          <div className="composer">
            <textarea
              value={text}
              placeholder={
                selected
                  ? "Reply to this task…"
                  : "Describe the task…"
              }
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  void send();
                }
              }}
            />
            <button
              className="button primary"
              disabled={sending || !text.trim()}
              onClick={send}
            >
              <Send size={15} /> Send
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function BrainView({ snapshot, act }: { snapshot: Snapshot; act: Action }) {
  const [selectedId, setSelectedId] = useState<string | null>(
    snapshot.brainDocs[0]?.id ?? null,
  );
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"rule" | "skill">("rule");
  const [content, setContent] = useState("");
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const selected = snapshot.brainDocs.find((doc) => doc.id === selectedId);
  useEffect(() => {
    if (!selected) return;
    setName(selected.name);
    setKind(selected.kind);
    setContent(selected.content);
  }, [selected?.id, selected?.updatedAt]);

  async function importFiles(files: FileList | File[]) {
    const markdownFiles = Array.from(files).filter((file) =>
      file.name.toLowerCase().endsWith(".md"),
    );
    if (!markdownFiles.length) return;
    await act(async () => {
      for (const file of markdownFiles)
        await api.importBrainText(file.name, await file.text(), kind);
    });
  }

  function newDoc() {
    setSelectedId(null);
    setName("");
    setContent("");
  }
  async function save() {
    if (!name.trim()) return;
    const input: BrainDocInput = {
      id: selectedId ?? undefined,
      name: name.trim(),
      kind,
      content,
    };
    await act(() => api.saveBrainDoc(input));
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Brain</h1>
          <p>
            Drop Markdown rules and skills here. Agents receive these documents
            with their task context.
          </p>
        </div>
        <button className="button primary" onClick={newDoc}>
          <FilePlus2 size={15} /> New document
        </button>
      </div>
      <div className="brain-grid">
        <div className="panel doc-list">
          <div
            className={`drop-zone ${dragging ? "dragging" : ""}`}
            onDragOver={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              void importFiles(event.dataTransfer.files);
            }}
          >
            <Upload size={20} />
            <strong>Drop .md files</strong>
            <span>
              or{" "}
              <button
                className="button ghost compact"
                onClick={() => inputRef.current?.click()}
              >
                browse files
              </button>
            </span>
            <input
              ref={inputRef}
              type="file"
              accept=".md,text/markdown"
              multiple
              hidden
              onChange={(event) => {
                if (event.target.files) void importFiles(event.target.files);
                event.target.value = "";
              }}
            />
          </div>
          <div className="hint">
            Import as{" "}
            <select
              className="form-control"
              style={{ width: 105, marginLeft: 4, padding: "4px 6px" }}
              value={kind}
              onChange={(event) =>
                setKind(event.target.value as "rule" | "skill")
              }
            >
              <option value="rule">Rules</option>
              <option value="skill">Skills</option>
            </select>
          </div>
          <div className="side-subhead">
            Documents ({snapshot.brainDocs.length})
          </div>
          {snapshot.brainDocs.length === 0 && (
            <p className="muted small">
              Add the rules and skills you want your office to follow.
            </p>
          )}
          {snapshot.brainDocs.map((doc) => (
            <button
              key={doc.id}
              className={`doc-item ${selectedId === doc.id ? "selected" : ""}`}
              onClick={() => setSelectedId(doc.id)}
            >
              <strong>{doc.name}</strong>
              <span>
                {titleCase(doc.kind)} · {formatTime(doc.updatedAt)}
              </span>
            </button>
          ))}
        </div>
        <div className="panel doc-editor">
          <div className="form-grid" style={{ marginBottom: 14 }}>
            <label className="field">
              Document name
              <input
                value={name}
                placeholder="e.g. coding-rules.md"
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <label className="field">
              Type
              <select
                value={kind}
                onChange={(event) =>
                  setKind(event.target.value as "rule" | "skill")
                }
              >
                <option value="rule">Rule</option>
                <option value="skill">Skill</option>
              </select>
            </label>
          </div>
          <label className="eyebrow" style={{ marginBottom: 8 }}>
            Markdown content
          </label>
          <textarea
            value={content}
            placeholder={
              "# Office rules\n\n- Run the project tests before sending work to QA.\n- Ask before changing the database schema."
            }
            onChange={(event) => setContent(event.target.value)}
          />
          <div className="doc-editor-actions">
            {selected && (
              <button
                className="button danger"
                onClick={() =>
                  act(async () => {
                    await api.deleteBrainDoc(selected.id);
                    newDoc();
                  })
                }
              >
                <Trash2 size={14} /> Delete
              </button>
            )}
            <button
              className="button primary"
              disabled={!name.trim()}
              onClick={save}
            >
              <Save size={14} /> Save document
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function BuilderSidebar({
  snapshot,
  newName,
  setNewName,
  newWallLayout,
  setNewWallLayout,
  selectedRoomId,
  setSelectedRoomId,
  act,
  onAddDepartment,
  onAddSharedRoom,
}: {
  snapshot: Snapshot;
  newName: string;
  setNewName: (name: string) => void;
  newWallLayout: WallLayout;
  setNewWallLayout: (layout: WallLayout) => void;
  selectedRoomId: string | null;
  setSelectedRoomId: (id: string | null) => void;
  act: Action;
  onAddDepartment: (name: string) => Promise<boolean>;
  onAddSharedRoom: (kind: "pantry" | "lounge") => Promise<boolean>;
}) {
  const [editName, setEditName] = useState("");
  const rooms = gridRooms(snapshot.layout.rooms);
  const selected = rooms.find(
    (room) => room.id === selectedRoomId,
  );
  const selectedDepartment = selected?.kind === "department"
    ? snapshot.departments.find((department) => department.name.toLowerCase() === selected.name.toLowerCase()) : undefined;
  const orphanDepartments = snapshot.departments.filter((department) => !rooms.some((room) =>
    room.kind === "department" && room.name.toLowerCase() === department.name.toLowerCase()));
  useEffect(() => {
    setEditName(selected?.name ?? "");
  }, [selected?.id, selected?.name]);

  async function changeRoom(updated: OfficeRoom) {
    await act(async () => {
      await api.saveLayout({
        rooms: rooms.map((room) =>
          room.id === updated.id ? updated : room,
        ),
      });
      if (updated.kind === "department" && updated.name !== selected?.name)
        await api.saveDepartment(updated.name, updated.id);
    });
  }

  async function removeDepartment(department: Snapshot["departments"][number]) {
    if (!window.confirm(`Delete ${department.name} department and its agents? Task history will stay.`)) return;
    if (await act(() => api.deleteDepartment(department.id))) setSelectedRoomId(null);
  }

  async function removeSelectedRoom() {
    if (!selected) return;
    const lastDepartmentRoom = rooms.filter((room) =>
      room.kind === "department" && room.name.toLowerCase() === selected.name.toLowerCase()).length === 1;
    if (selectedDepartment && lastDepartmentRoom) {
      await removeDepartment(selectedDepartment);
    } else if (await act(() => api.saveLayout({ rooms: rooms.filter((room) => room.id !== selected.id) }))) {
      setSelectedRoomId(null);
    }
  }

  return (
    <aside className="workspace-side builder-tools">
      <h2 className="side-header">
        <LayoutGrid size={18} /> Build Office
      </h2>
      <div className="builder-presets">
        <button className="button" onClick={() => void act(() => api.saveLayout({ rooms: DEFAULT_ROOMS }))}>Starter office</button>
      </div>
      <p className="hint">
        Drag a room button to an empty square, or click to use the next free square.
        Drag room blocks to move them; dropping on another room swaps them.
        Auto connect joins blue walls with doors between rooms. No walls keeps the furniture on an open floor.
      </p>
      <label className="field">
        Wall layout for new room
        <select value={newWallLayout} onChange={(event) => setNewWallLayout(event.target.value as WallLayout)}>
          {WALL_LAYOUTS.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <div className="side-subhead">Add department</div>
      <label className="field">
        Name
        <input
          value={newName}
          placeholder="e.g. Design"
          onChange={(event) => setNewName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void onAddDepartment(newName);
          }}
        />
      </label>
      <button
        className="button primary"
        disabled={!newName.trim()}
        draggable={Boolean(newName.trim())}
        onDragStart={(event) => {
          event.dataTransfer.effectAllowed = "copy";
          event.dataTransfer.setData("application/x-happy-office-new-room", JSON.stringify({ kind: "department", name: newName.trim(), wallLayout: newWallLayout }));
        }}
        onClick={() => void onAddDepartment(newName)}
      >
        <Plus size={14} /> Add department
      </button>
      <div className="side-subhead">Shared rooms</div>
      <div className="builder-move">
        <button className="button" draggable onDragStart={(event) => {
          event.dataTransfer.effectAllowed = "copy";
          event.dataTransfer.setData("application/x-happy-office-new-room", JSON.stringify({ kind: "pantry", wallLayout: newWallLayout }));
        }} onClick={() => void onAddSharedRoom("pantry")}>
          <Plus size={14} /> Pantry
        </button>
        <button className="button" draggable onDragStart={(event) => {
          event.dataTransfer.effectAllowed = "copy";
          event.dataTransfer.setData("application/x-happy-office-new-room", JSON.stringify({ kind: "lounge", wallLayout: newWallLayout }));
        }} onClick={() => void onAddSharedRoom("lounge")}>
          <Plus size={14} /> Lounge
        </button>
      </div>
      <div className="side-subhead">Rooms ({snapshot.layout.rooms.length})</div>
      {rooms.map((room) => {
        const isSelected = room.id === selectedRoomId;
        const roomDepartment = room.kind === "department"
          ? snapshot.departments.find((department) => department.name.toLowerCase() === room.name.toLowerCase()) : undefined;
        const isLastDepartmentRoom = Boolean(roomDepartment && rooms.filter((item) =>
          item.kind === "department" && item.name.toLowerCase() === room.name.toLowerCase()).length === 1);
        const roomLabel = room.kind === "department" ? `${room.desks ?? 0} desks` : titleCase(room.kind);
        return <div key={room.id} className={`room-entry ${isSelected ? "selected" : ""}`}>
          {isSelected ? (
            <>
              <div className="room-row" onClick={() => setSelectedRoomId(null)}>
                <input
                  aria-label="Room name"
                  value={editName}
                  onClick={(event) => event.stopPropagation()}
                  onChange={(event) => setEditName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && editName.trim())
                      void changeRoom({ ...room, name: editName.trim() });
                  }}
                />
                <small>{roomLabel}</small>
              </div>
              <div className="room-entry-controls">
                <select aria-label="Wall layout" value={roomWallLayout(room)} onChange={(event) => {
                  const wallLayout = event.target.value as WallLayout;
                  void changeRoom({ ...room, wallLayout, rotation: 0 });
                }} onClick={(event) => event.stopPropagation()}>
                  {WALL_LAYOUTS.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
                </select>
                <div className="room-entry-actions">
                  <button
                    className="button"
                    disabled={!editName.trim() || editName.trim() === room.name}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (editName.trim()) void changeRoom({ ...room, name: editName.trim() });
                    }}
                  >
                    <Save size={14} /> Save
                  </button>
                  <button
                    className="button danger"
                    title={isLastDepartmentRoom ? "Delete this department and its agents; task history stays" : "Remove this room; agents stay in their department"}
                    onClick={(event) => {
                      event.stopPropagation();
                      void removeSelectedRoom();
                    }}
                  >
                    <Trash2 size={14} /> Delete
                  </button>
                </div>
              </div>
            </>
          ) : (
            <button className="room-row" onClick={() => setSelectedRoomId(room.id)}>
              <span>{room.name}</span>
              <small>{roomLabel}</small>
            </button>
          )}
        </div>;
      })}
      {orphanDepartments.length > 0 && <>
        <div className="side-subhead">Departments without rooms</div>
        {orphanDepartments.map((department) => <button key={department.id} className="button danger"
          onClick={() => void removeDepartment(department)}>
          <Trash2 size={14} /> Delete {department.name} department
        </button>)}
      </>}
    </aside>
  );
}

function App() {
  const [view, setView] = useState<View>("office");
  const [navCollapsed, setNavCollapsed] = useState(false);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState("");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);
  const [newDepartmentName, setNewDepartmentName] = useState("");
  const [newWallLayout, setNewWallLayout] = useState<WallLayout>('auto');
  const [gridSize, setGridSize] = useState<OfficeGridSize>({
    columns: STARTER_GRID_COLUMNS, rows: 2, originX: 0, originY: 0,
    placementColumns: STARTER_GRID_COLUMNS,
  });
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [terminalFocus, setTerminalFocus] = useState<{ agentId: string; key: string } | null>(null);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [agentDialogOpen, setAgentDialogOpen] = useState(false);
  const [projectPath, setProjectPath] = useState("");
  const [outputs, setOutputs] = useState<Record<string, string>>({});
  const pendingOutput = useRef<Record<string, string>>({});
  const outputTimer = useRef<number | null>(null);
  const stateTimer = useRef<number | null>(null);

  const refresh = useCallback(async () => {
    try {
      const state = await api.getSnapshot();
      setSnapshot(state);
      setError("");
    } catch (cause) {
      setError(String(cause));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    // Tauri enables WebView2 pinch delivery together with browser zoom shortcuts.
    const preventPageZoom = (event: WheelEvent) => {
      if (event.ctrlKey) event.preventDefault();
    };
    const preventZoomShortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && ['+', '=', '-', '_', '0'].includes(event.key))
        event.preventDefault();
    };
    window.addEventListener('wheel', preventPageZoom, { capture: true, passive: false });
    window.addEventListener('keydown', preventZoomShortcut, true);
    return () => {
      window.removeEventListener('wheel', preventPageZoom, true);
      window.removeEventListener('keydown', preventZoomShortcut, true);
    };
  }, []);
  useEffect(() => {
    setProjectPath(snapshot?.projectPath ?? "");
  }, [snapshot?.projectPath]);
  useEffect(() => {
    if (!snapshot?.tasks.length || selectedTaskId) return;
    setSelectedTaskId(
      [...snapshot.tasks].sort((a, b) =>
        b.createdAt.localeCompare(a.createdAt),
      )[0].id,
    );
  }, [snapshot?.tasks, selectedTaskId]);
  useEffect(() => {
    let unsubscribeRun: (() => void) | undefined;
    let unsubscribeState: (() => void) | undefined;
    let mounted = true;
    void api
      .subscribeRunEvents((event) => {
        pendingOutput.current[event.runId] =
          (pendingOutput.current[event.runId] ?? "") + event.chunk;
        if (outputTimer.current !== null) return;
        outputTimer.current = window.setTimeout(() => {
          const batch = pendingOutput.current;
          pendingOutput.current = {};
          outputTimer.current = null;
          setOutputs((current) => {
            const next = { ...current };
            for (const [runId, chunk] of Object.entries(batch))
              next[runId] = ((next[runId] ?? "") + chunk).slice(-100_000);
            return next;
          });
        }, 100);
      })
      .then((unlisten) => {
        if (mounted) unsubscribeRun = unlisten;
        else unlisten();
      })
      .catch(() => {});
    void api
      .subscribeStateChanges(() => {
        if (stateTimer.current !== null) return;
        stateTimer.current = window.setTimeout(() => {
          stateTimer.current = null;
          void refresh();
        }, 160);
      })
      .then((unlisten) => {
        if (mounted) unsubscribeState = unlisten;
        else unlisten();
      })
      .catch(() => {});
    return () => {
      mounted = false;
      unsubscribeRun?.();
      unsubscribeState?.();
      if (outputTimer.current !== null)
        window.clearTimeout(outputTimer.current);
      if (stateTimer.current !== null) window.clearTimeout(stateTimer.current);
    };
  }, [refresh]);

  useEffect(() => {
    if (!selectedRunId) return;
    void api
      .getRunOutput(selectedRunId)
      .then((text) => setOutputs((current) => {
        const saved = text.slice(-100_000);
        return { ...current, [selectedRunId]: (current[selectedRunId]?.length ?? 0) > saved.length ? current[selectedRunId] : saved };
      }))
      .catch(() => {});
  }, [selectedRunId]);

  const act = useCallback(
    async (action: () => Promise<unknown>) => {
      try {
        setError("");
        await action();
        await refresh();
        return true;
      } catch (cause) {
        setError(String(cause));
        return false;
      }
    },
    [refresh],
  );

  async function browseProjectFolder() {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        defaultPath: snapshot?.projectPath || undefined,
      });
      if (selected) await act(() => api.setProjectPath(selected));
    } catch (cause) {
      setError(String(cause));
    }
  }

  async function addDepartmentRoom(name: string, at?: { gridX: number; gridY: number }, wallLayout = newWallLayout): Promise<boolean> {
    if (!snapshot || !name.trim()) return false;
    const placed = gridRooms(snapshot.layout.rooms);
    const trimmed = name.trim();
    const existing = snapshot.departments.find((item) => item.name.toLowerCase() === trimmed.toLowerCase());
    const cell = at ?? nextGridCell(placed, gridSize.placementColumns);
    const room = { ...makeDepartmentRoom(snapshot.layout.rooms, trimmed), ...cell,
      wallLayout, rotation: 0 as const };
    if (existing) room.id = existing.id;
    const saved = await act(async () => {
      if (snapshot.layout.rooms.some((item) => item.kind === "department" && item.name.toLowerCase() === trimmed.toLowerCase()))
        throw new Error("This department already has a room. Add another room from the selected department instead.");
      if (placed.some((item) => item.gridX === cell.gridX && item.gridY === cell.gridY))
        throw new Error("That grid square already has a room");
      if (!existing) await api.saveDepartment(trimmed, room.id);
      await api.saveLayout({ rooms: [...placed, room] });
    });
    if (saved) {
      setSelectedRoomId(room.id);
      setNewDepartmentName("");
    }
    return saved;
  }

  async function addSharedRoom(kind: "pantry" | "lounge", at?: { gridX: number; gridY: number }, wallLayout = newWallLayout): Promise<boolean> {
    if (!snapshot) return false;
    const placed = gridRooms(snapshot.layout.rooms);
    const shared = snapshot.layout.rooms.filter((room) => room.kind !== "department");
    const label = kind === "pantry" ? "Pantry" : "Lounge";
    const cell = at ?? nextGridCell(placed, gridSize.placementColumns);
    const room: OfficeRoom = {
      id: crypto.randomUUID(),
      name: shared.some((item) => item.name === label)
        ? `${label} ${shared.filter((item) => item.kind === kind).length + 1}`
        : label,
      kind,
      x: shared.length ? Math.max(...shared.map((item) => item.x + item.width / 2)) + 6 : 0,
      z: 9,
      width: 8,
      depth: 8,
      ...cell,
      wallLayout,
      rotation: 0,
    };
    const saved = await act(async () => {
      if (placed.some((item) => item.gridX === cell.gridX && item.gridY === cell.gridY))
        throw new Error("That grid square already has a room");
      await api.saveLayout({ rooms: [...placed, room] });
    });
    if (saved) setSelectedRoomId(room.id);
    return saved;
  }

  async function moveRoom(id: string, gridX: number, gridY: number): Promise<boolean> {
    if (!snapshot) return false;
    if (!Number.isInteger(gridX) || gridX < gridSize.originX - 1 || gridX > gridSize.originX + gridSize.columns ||
      !Number.isInteger(gridY) || gridY < gridSize.originY - 1 || gridY > gridSize.originY + gridSize.rows) return false;
    const placed = gridRooms(snapshot.layout.rooms);
    const room = placed.find((item) => item.id === id);
    if (!room) return false;
    if (room.gridX === gridX && room.gridY === gridY) return true;
    const other = placed.find((item) => item.id !== id && item.gridX === gridX && item.gridY === gridY);
    const saved = await act(() => api.saveLayout({ rooms: placed.map((item) =>
      item.id === id ? { ...item, gridX, gridY }
        : item.id === other?.id ? { ...item, gridX: room.gridX, gridY: room.gridY }
          : item,
    ) }));
    if (saved) setSelectedRoomId(id);
    return saved;
  }

  function dropRoom(drop: { id?: string; kind?: OfficeRoom["kind"]; name?: string; wallLayout?: WallLayout; gridX: number; gridY: number }) {
    if (!Number.isInteger(drop.gridX) || !Number.isInteger(drop.gridY) ||
      drop.gridX < gridSize.originX || drop.gridX >= gridSize.originX + gridSize.columns ||
      drop.gridY < gridSize.originY || drop.gridY >= gridSize.originY + gridSize.rows) return;
    if (drop.id) void moveRoom(drop.id, drop.gridX, drop.gridY);
    else if (drop.kind === "department") void addDepartmentRoom(drop.name ?? "", drop, drop.wallLayout);
    else if (drop.kind === "pantry" || drop.kind === "lounge") void addSharedRoom(drop.kind, drop, drop.wallLayout);
  }

  const sceneAgents = useMemo<OfficeAgent[]>(
    () => {
      const managerId = snapshot?.agents.find((agent) => agent.id === "office-manager" && agent.department.toLowerCase() === "manager" && agent.role === "senior")?.id
        ?? snapshot?.agents.find((agent) => agent.department.toLowerCase() === "manager" && agent.role === "senior")?.id;
      return snapshot?.agents.flatMap((agent): OfficeAgent[] => {
        const rooms = snapshot.layout.rooms.filter(
          (item) =>
            item.kind === "department" &&
            (item.id === agent.department ||
              (item.id === "manager-office" && agent.department.toLowerCase() === "manager") ||
              item.name.toLowerCase() === agent.department.toLowerCase()),
        );
        const people = snapshot.agents.filter(
          (item) => item.department.toLowerCase() === agent.department.toLowerCase(),
        );
        let deskIndex = people.findIndex((item) => item.id === agent.id);
        const room = rooms.find((item) => {
          const capacity = item.desks ?? 0;
          if (deskIndex < capacity) return true;
          deskIndex -= capacity;
          return false;
        }) ?? rooms.at(-1);
        if (!room) return [];
        return [{
          id: agent.id,
          name: agent.name,
          departmentId: room.id,
          status: agentWorkStatus(agent, snapshot),
          role: agent.role,
          isManager: agent.id === managerId,
        }];
      }) ?? [];
    },
    [snapshot],
  );
  const runCount = snapshot?.runs.filter(isActive).length ?? 0;
  function selectAgent(id: string) {
    setSelectedAgentId((current) => current === id ? null : id);
  }

  return (
    <div className="app">
      {isPreviewMode && (
        <div className="preview-banner">
          Visual preview · Open with Tauri to save changes and run CLI agents.
        </div>
      )}
      {error && <div className="error-banner">{error}</div>}
      <div className="workspace">
        <aside className={`sidenav${navCollapsed ? " collapsed" : ""}`}>
          <div className="sidenav-brand">
            <img className="sidenav-brand-icon" src="/happy-office-icon.png" alt="" />
            {!navCollapsed && <img className="sidenav-brand-wordmark" src="/happy-office-wordmark.png" alt="Happy Office" />}
          </div>
          <div className="sidenav-head">
            {!navCollapsed && <span>Navigation</span>}
            <button type="button" onClick={() => setNavCollapsed((collapsed) => !collapsed)}
              aria-label={navCollapsed ? "Expand navigation" : "Collapse navigation"}
              title={navCollapsed ? "Expand navigation" : "Collapse navigation"}>
              {navCollapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
            </button>
          </div>
          <nav className="nav" aria-label="Main navigation">
            {navItems.map(({ id, label, Icon }) => (
              <button type="button" key={id} className={view === id ? "active" : ""}
                aria-label={label} aria-current={view === id ? "page" : undefined}
                title={navCollapsed ? label : undefined} onClick={() => setView(id)}>
                <Icon size={18} />
                {!navCollapsed && <span>{label}</span>}
              </button>
            ))}
          </nav>
          <div className="sidenav-footer">
            {navCollapsed ? (
              <button type="button" className="sidenav-folder-icon" aria-label="Browse project folders"
                title={snapshot?.projectPath || "Choose a project folder"} disabled={isPreviewMode}
                onClick={() => void browseProjectFolder()}><Folder size={18} /></button>
            ) : (
              <div className="sidenav-project">
                <label htmlFor="project-folder-path">Project folder</label>
                <input id="project-folder-path" aria-label="Project folder path"
                  title={projectPath || "Local project folder path"} placeholder="Project folder path"
                  value={projectPath} onChange={(event) => setProjectPath(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !isPreviewMode && projectPath.trim() !== (snapshot?.projectPath ?? ""))
                      void act(() => api.setProjectPath(projectPath.trim()));
                  }} />
                <div className="sidenav-project-actions">
                  <button type="button" className="button compact" disabled={isPreviewMode}
                    onClick={() => void browseProjectFolder()}><Folder size={14} /> Browse</button>
                  {projectPath.trim() && projectPath !== (snapshot?.projectPath ?? "") && (
                    <button className="button compact" type="button" aria-label="Save project folder path"
                      disabled={isPreviewMode} onClick={() => void act(() => api.setProjectPath(projectPath.trim()))}>
                      <Check size={13} />
                    </button>
                  )}
                  {snapshot?.projectPath && (
                    <button type="button" className="button compact" aria-label="Clear project folder"
                      title="Remove the selected project folder" disabled={isPreviewMode}
                      onClick={() => void act(() => api.setProjectPath(""))}><X size={15} /></button>
                  )}
                </div>
              </div>
            )}
            <span className={`run-pill${navCollapsed ? " compact" : ""}`}
              aria-label={`${runCount} running`} title={`${runCount} running`}>
              {navCollapsed ? runCount : `${runCount} running`}
            </span>
          </div>
        </aside>
        <div className="workspace-main">
          {view === "office" && snapshot && (
            <div className="workspace office-workspace" style={{ minHeight: 0 }}>
              <div className="workspace-main">
                <div className="scene-wrap">
                  <ModularOffice
                    rooms={snapshot.layout.rooms}
                    agents={sceneAgents}
                    selectedAgentId={selectedAgentId}
                    onSelectAgent={selectAgent}
                    className="scene-canvas"
                  />
                  {sceneAgents.some((agent) => agent.id === selectedAgentId && (agent.status === 'idle' || agent.status === 'done' || agent.status === 'blocked')) && (
                    <div className="scene-overlay">
                      <span className="scene-label">Choose a highlighted chair to seat this agent</span>
                    </div>
                  )}
                </div>
              </div>
              {snapshot && (
                <AgentSidebar
                  snapshot={snapshot}
                  selectedAgentId={selectedAgentId}
                  onHire={() => setAgentDialogOpen(true)}
                  onShowTerminal={(agentId) => {
                    setTerminalFocus({ agentId, key: crypto.randomUUID() });
                    setTerminalOpen(true);
                  }}
                  onRemove={async (id) => {
                    const agent = snapshot.agents.find((item) => item.id === id);
                    if (!agent || !window.confirm(`Delete ${agent.name} from the office?`)) return;
                    if (await act(() => api.removeAgent(id))) setSelectedAgentId(null);
                  }}
                />
              )}
            </div>
          )}
          {view === "tasks" && snapshot && (
            <TasksView
              snapshot={snapshot}
              selectedTaskId={selectedTaskId}
              setSelectedTaskId={setSelectedTaskId}
              onDeleteTask={async (id) => {
                const runIds = new Set(snapshot.runs.filter((run) => run.taskId === id).map((run) => run.id));
                const deleted = await act(() => api.removeTask(id));
                if (deleted) {
                  setSelectedTaskId(null);
                  setSelectedRunId((current) => current && runIds.has(current) ? null : current);
                  setOutputs((current) => Object.fromEntries(Object.entries(current).filter(([runId]) => !runIds.has(runId))));
                  for (const runId of runIds) delete pendingOutput.current[runId];
                }
                return deleted;
              }}
              act={act}
            />
          )}
          {view === "brain" && snapshot && (
            <BrainView snapshot={snapshot} act={act} />
          )}
          <SetupWorkspace snapshot={snapshot} visible={view === "setup"}
            onSaveAgent={(agent, cliCommand) => act(() => api.saveAgent({ ...agent, cliCommand }))} />
          {view === "build" && snapshot && (
            <div className="workspace" style={{ minHeight: 0 }}>
              <div className="workspace-main">
                <div className="scene-wrap">
                  <ModularOffice
                    rooms={snapshot.layout.rooms}
                    agents={sceneAgents}
                    selectedRoomId={selectedRoomId}
                    onSelectRoom={setSelectedRoomId}
                    onDropRoom={dropRoom}
                    onGridSizeChange={setGridSize}
                    className="scene-canvas"
                  />
                </div>
              </div>
              <BuilderSidebar
                snapshot={snapshot}
                newName={newDepartmentName}
                setNewName={setNewDepartmentName}
                newWallLayout={newWallLayout}
                setNewWallLayout={setNewWallLayout}
                selectedRoomId={selectedRoomId}
                setSelectedRoomId={setSelectedRoomId}
                act={act}
                onAddDepartment={addDepartmentRoom}
                onAddSharedRoom={addSharedRoom}
              />
            </div>
          )}
          {!snapshot && (
            <div className="empty-scene">
              <div>
                <CircleHelp size={28} />
                <h2>Connecting to the office</h2>
                <p>
                  Open this project with Tauri to run local CLI agents.
                </p>
              </div>
            </div>
          )}
          <AgentTerminals snapshot={snapshot} visible={view === "office"} open={terminalOpen}
            onToggle={() => setTerminalOpen((open) => !open)} focus={terminalFocus}
            selectedRunId={selectedRunId} onSelectRun={setSelectedRunId}
            outputs={outputs} onStopTask={(id) => { void act(() => api.stopTask(id)); }} />
        </div>
      </div>
      {agentDialogOpen && snapshot && (
        <AddAgentDialog
          snapshot={snapshot}
          onClose={() => setAgentDialogOpen(false)}
          onSave={(input) => act(() => api.saveAgent(input))}
        />
      )}
    </div>
  );
}

export default App;
