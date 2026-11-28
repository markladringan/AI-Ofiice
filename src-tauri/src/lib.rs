mod model;
mod store;
mod terminal;
mod workflow;

use crate::model::*;
use crate::store::Store;
use chrono::Utc;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{oneshot, Notify};
use uuid::Uuid;

pub(crate) struct OfficeState {
    pub store: Store,
    pub hire_lock: Mutex<()>,
    pub active: Mutex<HashMap<String, oneshot::Sender<()>>>,
    pub active_tasks: Mutex<HashSet<String>>,
    pub canceled_tasks: Mutex<HashSet<String>>,
    pub run_count: Mutex<usize>,
    pub run_available: Notify,
    pub data_dir: PathBuf,
    pub terminals: Mutex<HashMap<String, terminal::TerminalSession>>,
}

pub(crate) fn new_id() -> String {
    Uuid::new_v4().to_string()
}

pub(crate) fn now() -> String {
    Utc::now().to_rfc3339()
}

pub(crate) fn changed(app: &AppHandle) {
    let _ = app.emit("office-state-changed", ());
}

#[tauri::command]
fn load_state(state: State<'_, Arc<OfficeState>>) -> Result<OfficeSnapshot, String> {
    state.store.snapshot()
}

#[tauri::command]
fn set_project_path(
    app: AppHandle,
    state: State<'_, Arc<OfficeState>>,
    path: String,
) -> Result<(), String> {
    let selected = normalize_project_path(&path)?;
    state.store.set_setting("project_path", &selected)?;
    changed(&app);
    Ok(())
}

fn normalize_project_path(path: &str) -> Result<Option<String>, String> {
    if path.trim().is_empty() { return Ok(None); }
    let canonical = std::fs::canonicalize(path.trim()).map_err(|error| error.to_string())?;
    if !canonical.is_dir() {
        return Err("Choose an existing project folder".into());
    }
    Ok(Some(canonical.to_string_lossy().into_owned()))
}

#[tauri::command]
fn save_department(
    app: AppHandle,
    state: State<'_, Arc<OfficeState>>,
    input: DepartmentInput,
) -> Result<Department, String> {
    let name = input.name.trim();
    if name.is_empty() {
        return Err("Department name is required".into());
    }
    let id = input.id.unwrap_or_else(new_id);
    let previous = state.store.get::<Department>("department", &id)?;
    if state
        .store
        .list::<Department>("department")?
        .iter()
        .any(|department| department.name.eq_ignore_ascii_case(name) && department.id != id)
    {
        return Err("That department already exists".into());
    }
    let department = Department {
        id: id.clone(),
        name: name.into(),
    };
    state.store.put("department", &id, &department)?;
    if let Some(previous) = previous {
        if previous.name != name {
            for mut agent in state.store.list::<Agent>("agent")? {
                if agent.department == previous.name {
                    agent.department = name.into();
                    state.store.put("agent", &agent.id, &agent)?;
                }
            }
        }
    }
    if !state
        .store
        .list::<Agent>("agent")?
        .iter()
        .any(|agent| agent.department.eq_ignore_ascii_case(name) && agent.role == "senior")
    {
        let senior = Agent {
            id: new_id(),
            name: format!("Senior {name}"),
            department: name.into(),
            role: "senior".into(),
            harness_id: None,
            manager_id: None,
        };
        state.store.put("agent", &senior.id, &senior)?;
    }
    changed(&app);
    Ok(department)
}

#[tauri::command]
fn delete_department(app: AppHandle, state: State<'_, Arc<OfficeState>>, id: String) -> Result<(), String> {
    let active_tasks = state.active_tasks.lock().map_err(|error| error.to_string())?;
    if !active_tasks.is_empty() { return Err("Wait for active tasks to finish before deleting a department".into()); }
    let terminals = state.terminals.lock().map_err(|error| error.to_string())?;
    let _hire_guard = state.hire_lock.lock().map_err(|error| error.to_string())?;
    let department = state.store.get::<Department>("department", &id)?.ok_or("Department was not found")?;
    let agent_ids = state.store.list::<Agent>("agent")?.into_iter()
        .filter(|agent| agent.department.eq_ignore_ascii_case(&department.name))
        .map(|agent| agent.id).collect::<Vec<_>>();
    if terminals.values().any(|terminal| terminal.agent_id.as_ref().is_some_and(|id| agent_ids.contains(id))) {
        return Err("Close this department's agent terminals before deleting it".into());
    }
    state.store.delete_department_and_agents(&department)?;
    drop(terminals);
    drop(active_tasks);
    changed(&app);
    Ok(())
}

#[tauri::command]
fn save_agent(
    app: AppHandle,
    state: State<'_, Arc<OfficeState>>,
    input: AgentInput,
) -> Result<Agent, String> {
    let name = input.name.trim();
    if name.is_empty() || !["senior", "worker"].contains(&input.role.as_str()) {
        return Err("Agent name and valid role are required".into());
    }
    if !state
        .store
        .list::<Department>("department")?
        .iter()
        .any(|department| department.name.eq_ignore_ascii_case(&input.department))
    {
        return Err("Create the department before adding an agent".into());
    }
    let command = input.cli_command.as_deref().map(str::trim);
    let new_harness = match command {
        Some("") | None => None,
        Some(command) => {
            if command.contains(['\r', '\n', '\0']) {
                return Err("Enter one CLI executable name or path".into());
            }
            let existing = state.store.list::<Harness>("harness")?
                .into_iter().find(|harness| harness.command.eq_ignore_ascii_case(command));
            if let Some(harness) = existing {
                Some(harness)
            } else {
                let name = std::path::Path::new(command).file_stem()
                    .and_then(|stem| stem.to_str()).unwrap_or(command).to_lowercase();
                let (args, mode) = default_cli_invocation(command);
                Some(Harness { id: new_id(), name, command: command.into(), args, mode: mode.into() })
            }
        }
    };
    let harness_id = if command.is_some() {
        new_harness.as_ref().map(|harness| harness.id.clone())
    } else {
        input.harness_id.clone()
    };
    if let Some(harness_id) = &harness_id {
        if new_harness.as_ref().is_none_or(|harness| &harness.id != harness_id)
            && state.store.get::<Harness>("harness", harness_id)?.is_none() {
            return Err("Choose a configured CLI command".into());
        }
    }
    let agent = Agent {
        id: input.id.unwrap_or_else(new_id),
        name: name.into(),
        department: input.department,
        role: input.role,
        harness_id,
        manager_id: input.manager_id,
    };
    let _hire_guard = state.hire_lock.lock().map_err(|error| error.to_string())?;
    let layout = if state.store.get::<Agent>("agent", &agent.id)?.is_none() {
        let headcount = state
            .store
            .list::<Agent>("agent")?
            .into_iter()
            .filter(|existing| existing.department.eq_ignore_ascii_case(&agent.department))
            .count();
        workflow::annex_for_hire(state.inner(), &agent.department, headcount + 1)?
    } else {
        None
    };
    if let Some(harness) = new_harness {
        state.store.put("harness", &harness.id, &harness)?;
    }
    state.store.put_agent_with_layout(&agent, layout.as_ref())?;
    changed(&app);
    Ok(agent)
}

#[tauri::command]
fn delete_agent(
    app: AppHandle,
    state: State<'_, Arc<OfficeState>>,
    id: String,
) -> Result<(), String> {
    let active_tasks = state.active_tasks.lock().map_err(|error| error.to_string())?;
    if !active_tasks.is_empty() {
        return Err("Wait for active tasks to finish before deleting an agent".into());
    }
    let terminals = state.terminals.lock().map_err(|error| error.to_string())?;
    if terminals.values().any(|terminal| terminal.agent_id.as_deref() == Some(id.as_str())) {
        return Err("Close this agent's terminal before deleting them".into());
    }
    let _hire_guard = state.hire_lock.lock().map_err(|error| error.to_string())?;
    state.store.delete_agent_and_unlink(&id)?;
    drop(terminals);
    drop(active_tasks);
    changed(&app);
    Ok(())
}

#[tauri::command]
fn save_brain_doc(
    app: AppHandle,
    state: State<'_, Arc<OfficeState>>,
    input: BrainDocInput,
) -> Result<BrainDoc, String> {
    if input.name.trim().is_empty() || !["rule", "skill"].contains(&input.kind.as_str()) {
        return Err("Choose a Markdown file and set its kind to rule or skill".into());
    }
    if input.content.len() > 512_000 {
        return Err("A Brain Markdown file must be 500 KB or smaller".into());
    }
    let id = match input.id {
        Some(id) => id,
        None => state
            .store
            .list::<BrainDoc>("brain_doc")?
            .into_iter()
            .find(|doc| doc.kind == input.kind && doc.name.eq_ignore_ascii_case(input.name.trim()))
            .map(|doc| doc.id)
            .unwrap_or_else(new_id),
    };
    let doc = BrainDoc {
        id,
        name: input.name.trim().into(),
        kind: input.kind,
        content: input.content,
        updated_at: now(),
    };
    state.store.put("brain_doc", &doc.id, &doc)?;
    changed(&app);
    Ok(doc)
}

#[tauri::command]
fn delete_brain_doc(
    app: AppHandle,
    state: State<'_, Arc<OfficeState>>,
    id: String,
) -> Result<(), String> {
    state.store.delete("brain_doc", &id)?;
    changed(&app);
    Ok(())
}

#[tauri::command]
fn save_layout(
    app: AppHandle,
    state: State<'_, Arc<OfficeState>>,
    layout: Value,
) -> Result<(), String> {
    if !layout.get("rooms").is_some_and(Value::is_array) {
        return Err("Office layout needs a rooms array".into());
    }
    state.store.set_setting("layout", &layout)?;
    changed(&app);
    Ok(())
}

#[tauri::command]
fn create_task(
    app: AppHandle,
    state: State<'_, Arc<OfficeState>>,
    input: CreateTaskInput,
) -> Result<Task, String> {
    if input.prompt.trim().is_empty() {
        return Err("Write a task before sending it to a department".into());
    }
    if input.department_id.is_some() && input.agent_id.is_some() {
        return Err("Choose either a department or an agent for this task".into());
    }
    let assigned_agent = input.agent_id.as_deref()
        .map(|id| state.store.get::<Agent>("agent", id)?
            .ok_or_else(|| "Choose an existing agent".to_string()))
        .transpose()?;
    if assigned_agent.as_ref().is_some_and(|agent| agent.harness_id.is_none()) {
        return Err("Set this agent's CLI command before assigning a task".into());
    }
    let requested_department = if let Some(agent) = &assigned_agent {
        state.store.list::<Department>("department")?.into_iter()
            .find(|department| department.name.eq_ignore_ascii_case(&agent.department))
            .ok_or_else(|| "This agent's department no longer exists".to_string())
            .map(Some)?
    } else {
        input.department_id.as_deref().filter(|id| !id.is_empty())
            .map(|id| state.store.get::<Department>("department", id)?
                .ok_or_else(|| "Choose an existing department".to_string()))
            .transpose()?
    };
    let task = Task {
        id: new_id(),
        title: input.title.trim().to_string(),
        prompt: input.prompt.trim().to_string(),
        status: "new".into(),
        department: requested_department.as_ref().map(|department| department.name.clone()),
        owner_department_id: requested_department.as_ref().map(|department| department.id.clone()),
        assigned_agent_id: assigned_agent.as_ref().map(|agent| agent.id.clone()),
        round: 0,
        created_at: now(),
        updated_at: now(),
    };
    state.store.put("task", &task.id, &task)?;
    let message = TaskMessage {
        id: new_id(),
        task_id: task.id.clone(),
        from_agent_id: None,
        from_name: "You".into(),
        recipient_department: Some(requested_department.map(|department| department.name).unwrap_or_else(|| "Manager".into())),
        body: task.prompt.clone(),
        kind: "task".into(),
        created_at: now(),
    };
    if !state.store.put_message_if_task_exists(&message)? {
        return Err("Task was not found".into());
    }
    changed(&app);
    workflow::kickoff(app, state.inner().clone(), task.id.clone())?;
    Ok(task)
}

#[tauri::command]
async fn delete_task(
    app: AppHandle,
    state: State<'_, Arc<OfficeState>>,
    id: String,
) -> Result<(), String> {
    if state.active_tasks.lock().map_err(|error| error.to_string())?.contains(&id) {
        stop_task_inner(state.inner(), &id)?;
        changed(&app);
        for _ in 0..50 {
            if !state.active_tasks.lock().map_err(|error| error.to_string())?.contains(&id) { break; }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    }
    let active_tasks = state.active_tasks.lock().map_err(|error| error.to_string())?;
    if active_tasks.contains(&id) {
        return Err("The task is still stopping. Try deleting it again shortly".into());
    }
    let terminals = state.terminals.lock().map_err(|error| error.to_string())?;
    if terminals.values().any(|terminal| terminal.task_id.as_deref() == Some(id.as_str())) {
        return Err("Close terminals linked to this task before deleting it".into());
    }
    state.store.delete_task_with_history(&id)?;
    drop(terminals);
    drop(active_tasks);
    changed(&app);
    Ok(())
}

#[tauri::command]
fn add_task_message(
    app: AppHandle,
    state: State<'_, Arc<OfficeState>>,
    task_id: String,
    body: String,
) -> Result<TaskMessage, String> {
    let task = state
        .store
        .get::<Task>("task", &task_id)?
        .ok_or("Task was not found")?;
    let recipient = task.owner_department_id.as_deref()
        .map(|id| state.store.get::<Department>("department", id)?
            .ok_or_else(|| "The task's department no longer exists".to_string()))
        .transpose()?
        .map(|department| department.name)
        .unwrap_or_else(|| "Manager".into());
    if body.trim().is_empty() {
        return Err("Write a message before sending it".into());
    }
    let message = TaskMessage {
        id: new_id(),
        task_id: task_id.clone(),
        from_agent_id: None,
        from_name: "You".into(),
        recipient_department: Some(recipient),
        body: body.trim().into(),
        kind: "chat".into(),
        created_at: now(),
    };
    if !state.store.put_message_if_task_exists(&message)? {
        return Err("Task was not found".into());
    }
    changed(&app);
    if task.status != "running" && task.status != "queued" {
        workflow::kickoff(app, state.inner().clone(), task_id)?;
    }
    Ok(message)
}

#[tauri::command]
fn start_task(
    app: AppHandle,
    state: State<'_, Arc<OfficeState>>,
    task_id: String,
) -> Result<(), String> {
    workflow::kickoff(app, state.inner().clone(), task_id)
}

fn stop_task_inner(state: &Arc<OfficeState>, task_id: &str) -> Result<(), String> {
    let active_tasks = state.active_tasks.lock().map_err(|error| error.to_string())?;
    let mut task = state.store.get::<Task>("task", task_id)?.ok_or("Task was not found")?;
    if task.status == "canceled" && !active_tasks.contains(task_id) { return Ok(()); }
    if !active_tasks.contains(task_id) || !["queued", "running", "canceled"].contains(&task.status.as_str()) {
        return Err("Task is not running".into());
    }
    let run_ids = state.store.list::<Run>("run")?.into_iter()
        .filter(|run| run.task_id == task_id && ["queued", "running", "starting"].contains(&run.status.as_str()))
        .map(|run| run.id).collect::<Vec<_>>();
    let mut canceled = state.canceled_tasks.lock().map_err(|error| error.to_string())?;
    task.status = "canceled".into();
    task.updated_at = now();
    state.store.put("task", task_id, &task)?;
    canceled.insert(task_id.into());
    drop(canceled);
    drop(active_tasks);
    let mut active = state.active.lock().map_err(|error| error.to_string())?;
    for run_id in run_ids {
        if let Some(sender) = active.remove(&run_id) { let _ = sender.send(()); }
    }
    drop(active);
    state.run_available.notify_waiters();
    Ok(())
}

#[tauri::command]
fn stop_task(app: AppHandle, state: State<'_, Arc<OfficeState>>, task_id: String) -> Result<(), String> {
    stop_task_inner(state.inner(), &task_id)?;
    changed(&app);
    Ok(())
}

#[tauri::command]
fn cancel_run(
    app: AppHandle,
    state: State<'_, Arc<OfficeState>>,
    run_id: String,
) -> Result<(), String> {
    if let Some(sender) = state
        .active
        .lock()
        .map_err(|error| error.to_string())?
        .remove(&run_id)
    {
        let _ = sender.send(());
        changed(&app);
        return Ok(());
    }
    Err("This run has already ended or has not started".into())
}

#[tauri::command]
fn get_run_output(state: State<'_, Arc<OfficeState>>, run_id: String) -> Result<String, String> {
    state.store.output(&run_id)
}

#[tauri::command]
fn set_max_concurrent_runs(
    app: AppHandle,
    state: State<'_, Arc<OfficeState>>,
    limit: usize,
) -> Result<(), String> {
    if !(1..=4).contains(&limit) {
        return Err("Choose between one and four concurrent runs".into());
    }
    state.store.set_setting("max_concurrent_runs", &limit)?;
    state.run_available.notify_waiters();
    changed(&app);
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                if let Ok(Some(monitor)) = window.current_monitor() {
                    let scale = monitor.scale_factor();
                    let screen = monitor.size().to_logical::<f64>(scale);
                    let current = window.outer_size()?.to_logical::<f64>(scale);
                    let width = current.width.min(screen.width - 80.0);
                    let height = current.height.min(screen.height - 120.0);
                    if width < current.width || height < current.height {
                        window.set_size(tauri::LogicalSize::new(width, height))?;
                        window.center()?;
                    }
                }
            }
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;
            let store =
                Store::open(&data_dir.join("office.sqlite")).map_err(std::io::Error::other)?;
            app.manage(Arc::new(OfficeState {
                store,
                hire_lock: Mutex::new(()),
                active: Mutex::new(HashMap::new()),
                active_tasks: Mutex::new(HashSet::new()),
                canceled_tasks: Mutex::new(HashSet::new()),
                run_count: Mutex::new(0),
                run_available: Notify::new(),
                data_dir,
                terminals: Mutex::new(HashMap::new()),
            }));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            load_state,
            set_project_path,
            terminal::list_available_clis,
            terminal::start_terminal,
            terminal::write_terminal,
            terminal::resize_terminal,
            terminal::close_terminal,
            save_department,
            delete_department,
            save_agent,
            delete_agent,
            save_brain_doc,
            delete_brain_doc,
            save_layout,
            create_task,
            delete_task,
            add_task_message,
            start_task,
            stop_task,
            cancel_run,
            get_run_output,
            set_max_concurrent_runs,
        ])
        .run(tauri::generate_context!())
        .expect("failed to start Pixel AI Office");
}

#[cfg(test)]
mod tests {
    use super::{normalize_project_path, stop_task_inner, OfficeState, Run, Store, Task};
    use std::collections::{HashMap, HashSet};
    use std::sync::{Arc, Mutex};
    use tokio::sync::{oneshot, Notify};

    #[test]
    fn clearing_a_project_folder_removes_the_saved_selection() {
        let store = Store::open(std::path::Path::new(":memory:")).unwrap();
        store.set_setting("project_path", &Some("previous folder")).unwrap();
        store.set_setting("project_path", &normalize_project_path("  ").unwrap()).unwrap();
        assert!(store.snapshot().unwrap().project_path.is_none());
        assert!(normalize_project_path(&format!("{}/Cargo.toml", env!("CARGO_MANIFEST_DIR"))).is_err());
    }

    #[test]
    fn stopping_a_task_cancels_its_run_without_touching_other_tasks() {
        let state = Arc::new(OfficeState {
            store: Store::open(std::path::Path::new(":memory:")).unwrap(),
            hire_lock: Mutex::new(()), active: Mutex::new(HashMap::new()),
            active_tasks: Mutex::new(HashSet::from(["stopped".into(), "other".into()])),
            canceled_tasks: Mutex::new(HashSet::new()), run_count: Mutex::new(0),
            run_available: Notify::new(), data_dir: std::env::temp_dir(),
            terminals: Mutex::new(HashMap::new()),
        });
        for id in ["stopped", "other"] {
            state.store.put("task", id, &Task {
                id: id.into(), title: id.into(), prompt: id.into(), status: "running".into(),
                department: None, owner_department_id: None, assigned_agent_id: None,
                round: 0, created_at: super::now(), updated_at: super::now(),
            }).unwrap();
            state.store.put("run", id, &Run {
                id: id.into(), task_id: id.into(), agent_id: "agent".into(),
                harness_id: "cli".into(), status: "running".into(), exit_code: None,
                started_at: super::now(), ended_at: None,
            }).unwrap();
        }
        let (stopped_sender, mut stopped_receiver) = oneshot::channel();
        let (other_sender, mut other_receiver) = oneshot::channel();
        state.active.lock().unwrap().extend([
            ("stopped".into(), stopped_sender), ("other".into(), other_sender),
        ]);

        stop_task_inner(&state, "stopped").unwrap();

        assert_eq!(state.store.get::<Task>("task", "stopped").unwrap().unwrap().status, "canceled");
        assert_eq!(state.store.get::<Task>("task", "other").unwrap().unwrap().status, "running");
        assert!(state.canceled_tasks.lock().unwrap().contains("stopped"));
        assert!(stopped_receiver.try_recv().is_ok());
        assert!(matches!(other_receiver.try_recv(), Err(oneshot::error::TryRecvError::Empty)));
    }
}
