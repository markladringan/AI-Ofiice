use crate::model::{Agent, Harness, Task, TaskMessage};
use crate::OfficeState;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::hash_map::Entry;
use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};
use uuid::Uuid;

// shortcut: sessions live with this desktop process; use a separate daemon if window-close persistence is needed.
pub struct TerminalSession {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    pub agent_id: Option<String>,
    pub task_id: Option<String>,
}

impl Drop for TerminalSession {
    fn drop(&mut self) {
        let _ = self.killer.kill();
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TerminalOutput {
    id: String,
    bytes: Vec<u8>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TerminalExit {
    id: String,
    exit_code: Option<u32>,
}

#[derive(Deserialize)]
struct TeamPost { body: String }

#[derive(Deserialize)]
struct DelegationRequest { target: String, task: String }

fn task_context(state: &OfficeState, task_id: &str) -> Result<String, String> {
    let task = state.store.get::<Task>("task", task_id)?.ok_or("Task not found")?;
    let mut messages = state.store.list::<TaskMessage>("message")?
        .into_iter().filter(|message| message.task_id == task_id).collect::<Vec<_>>();
    messages.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    let mut text = format!("Task: {}\n{}\n\nTeam messages:\n", task.title, task.prompt);
    for message in messages {
        text.push_str(&format!("\n[{}] {}: {}\n", message.created_at, message.from_name, message.body));
    }
    Ok(text)
}

fn accept_team_posts(state: &OfficeState, task_id: &str, agent: Option<&Agent>,
                     outbox: &PathBuf, processed: &mut usize) -> Result<usize, String> {
    let contents = std::fs::read_to_string(outbox).map_err(|error| error.to_string())?;
    if contents.len() < *processed { *processed = 0; }
    let mut accepted = 0;
    for line in contents.get(*processed..).unwrap_or("").split_inclusive('\n') {
        if !line.ends_with('\n') { break; }
        if let Ok(post) = serde_json::from_str::<TeamPost>(line.trim_start_matches('\u{feff}')) {
            let body = post.body.trim();
            if !body.is_empty() && body.len() <= 10_000 {
                let message = TaskMessage {
                    id: crate::new_id(), task_id: task_id.into(),
                    from_agent_id: agent.map(|agent| agent.id.clone()),
                    from_name: agent.map(|agent| agent.name.clone()).unwrap_or_else(|| "You (Terminal)".into()),
                    recipient_department: None, body: body.into(), kind: "terminal".into(),
                    created_at: crate::now(),
                };
                if state.store.put_message_if_task_exists(&message)? { accepted += 1; }
            }
        }
        *processed += line.len();
    }
    Ok(accepted)
}

fn watch_team(app: AppHandle, state: Arc<OfficeState>, id: String, task_id: String,
              agent: Option<Agent>, inbox: PathBuf, outbox: PathBuf) {
    std::thread::spawn(move || {
        let mut processed = 0;
        let mut last_context = String::new();
        loop {
            if accept_team_posts(&state, &task_id, agent.as_ref(), &outbox, &mut processed).is_ok_and(|count| count > 0) {
                crate::changed(&app);
            }
            if let Ok(context) = task_context(&state, &task_id) {
                if context != last_context && std::fs::write(&inbox, &context).is_ok() { last_context = context; }
            }
            if state.terminals.lock().is_ok_and(|sessions| !sessions.contains_key(&id)) { break; }
            std::thread::sleep(Duration::from_millis(500));
        }
    });
}

fn process_delegations(app: &AppHandle, state: &Arc<OfficeState>, agent: &Agent, directory: &Path) -> Result<usize, String> {
    let mut count = 0;
    for entry in std::fs::read_dir(directory.join("requests")).map_err(|error| error.to_string())? {
        let path = entry.map_err(|error| error.to_string())?.path();
        if path.extension().is_none_or(|extension| extension != "json") { continue; }
        let Some(id) = path.file_stem().and_then(|stem| stem.to_str()) else { continue; };
        if Uuid::parse_str(id).is_err() { continue; }
        let response = directory.join("responses").join(format!("{id}.json"));
        let result = std::fs::read(&path).map_err(|error| error.to_string())
            .and_then(|bytes| {
                if bytes.len() > 12_000 { return Err("Delegation request is too large".into()); }
                serde_json::from_slice::<DelegationRequest>(&bytes).map_err(|error| error.to_string())
            })
            .and_then(|request| crate::workflow::delegate_task(app.clone(), state.clone(), agent,
                &request.target, &request.task, response.clone()));
        if let Err(error) = result {
            let temporary = response.with_extension("tmp");
            std::fs::write(&temporary, json!({ "ok": false, "result": error }).to_string())
                .map_err(|error| error.to_string())?;
            std::fs::rename(temporary, response).map_err(|error| error.to_string())?;
        }
        std::fs::remove_file(path).map_err(|error| error.to_string())?;
        count += 1;
    }
    Ok(count)
}

fn watch_delegations(app: AppHandle, state: Arc<OfficeState>, id: String, agent: Agent, directory: PathBuf) {
    std::thread::spawn(move || loop {
        let _ = process_delegations(&app, &state, &agent, &directory);
        if state.terminals.lock().is_ok_and(|sessions| !sessions.contains_key(&id)) { break; }
        std::thread::sleep(Duration::from_millis(300));
    });
}

fn pty_size(rows: u16, cols: u16) -> PtySize {
    PtySize { rows: rows.clamp(2, 200), cols: cols.clamp(10, 400), pixel_width: 0, pixel_height: 0 }
}

pub(crate) fn shared_cli_environment(data_dir: &Path) -> Result<(PathBuf, OsString), String> {
    let install_dir = data_dir.join("cli-install");
    let tools_dir = data_dir.join("cli-tools");
    std::fs::create_dir_all(&install_dir).map_err(|error| error.to_string())?;
    std::fs::create_dir_all(&tools_dir).map_err(|error| error.to_string())?;
    let mut path = tools_dir.into_os_string();
    path.push(if cfg!(windows) { ";" } else { ":" });
    path.push(if cfg!(windows) { install_dir.clone() } else { install_dir.join("bin") });
    if let Some(inherited) = std::env::var_os("PATH") {
        path.push(if cfg!(windows) { ";" } else { ":" });
        path.push(inherited);
    }
    Ok((install_dir, path))
}

fn find_cli(command: &str, shared_path: &OsString) -> Option<PathBuf> {
    let command = command.trim();
    if command.is_empty() || command.len() > 512 || command.contains(['\r', '\n', '\0']) {
        return None;
    }
    let requested = Path::new(command);
    if requested.is_absolute() {
        return requested.is_file().then(|| requested.to_path_buf());
    }
    if requested.components().count() != 1 { return None; }
    #[cfg(windows)]
    let suffixes: &[&str] = if requested.extension().is_some() { &[""] } else { &[".exe", ".ps1", ".cmd", ".bat", ".com", ""] };
    #[cfg(not(windows))]
    let suffixes: &[&str] = &[""];
    for directory in std::env::split_paths(shared_path) {
        for suffix in suffixes {
            let candidate = directory.join(format!("{command}{suffix}"));
            if candidate.is_file() { return Some(candidate); }
        }
    }
    None
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliAvailability {
    command: String,
    installed: bool,
    source: Option<&'static str>,
}

#[tauri::command]
pub fn list_available_clis(state: State<'_, Arc<OfficeState>>) -> Result<Vec<CliAvailability>, String> {
    let (install_dir, shared_path) = shared_cli_environment(&state.data_dir)?;
    Ok(["codex", "claude", "opencode", "copilot"].into_iter().map(|command| {
        let found = find_cli(command, &shared_path);
        let source = found.as_ref().map(|path| if path.starts_with(&install_dir) { "Shared office" } else { "This computer" });
        CliAvailability { command: command.into(), installed: found.is_some(), source }
    }).collect())
}

#[tauri::command]
pub fn start_terminal(
    app: AppHandle,
    state: State<'_, Arc<OfficeState>>,
    id: String,
    agent_id: Option<String>,
    cli_command: Option<String>,
    task_id: Option<String>,
    rows: u16,
    cols: u16,
) -> Result<String, String> {
    if Uuid::parse_str(&id).is_err() {
        return Err("Invalid terminal ID".into());
    }
    let agent = if let Some(agent_id) = agent_id {
        Some(state.store.get::<Agent>("agent", &agent_id)?.ok_or("Agent not found")?)
    } else { None };
    let office_departments = state.store.list::<crate::model::Department>("department")?
        .into_iter().filter(|item| !item.name.eq_ignore_ascii_case("Manager"))
        .map(|item| item.name).collect::<Vec<_>>().join(", ");
    if agent.is_some() && cli_command.is_some() {
        return Err("Choose either an office agent or a CLI command".into());
    }
    let (install_dir, shared_path) = shared_cli_environment(&state.data_dir)?;
    let cli = if let Some(agent) = &agent {
        let harness_id = agent.harness_id.as_ref().ok_or("Set this agent's CLI command first")?;
        let harness = state.store.get::<Harness>("harness", &harness_id)?.ok_or("Agent CLI command not found")?;
        Some(harness.command)
    } else if let Some(requested) = cli_command {
        let requested = requested.trim();
        let found = find_cli(requested, &shared_path)
            .ok_or_else(|| format!("CLI '{requested}' was not found. Install it in a terminal or check the command."))?;
        Some(found.to_string_lossy().into_owned())
    } else {
        None
    };
    if let Some(task_id) = &task_id {
        if state.store.get::<Task>("task", task_id)?.is_none() { return Err("Task not found".into()); }
    }
    let project = state.store.get_setting("project_path")?
        .and_then(|value| value.as_str().map(PathBuf::from))
        .filter(|path| path.is_dir());
    let mut cwd = project
        .or_else(|| std::env::var_os("USERPROFILE").map(PathBuf::from))
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from))
        .ok_or("Choose a project folder first")?;
    if let Some(task_id) = &task_id {
        let worktree = state.data_dir.join("worktrees").join(task_id);
        if worktree.is_dir() { cwd = worktree; }
    }
    let tools_dir = state.data_dir.join("cli-tools");
    std::fs::write(tools_dir.join("office-team.ps1"), include_str!("../resources/office-team.ps1")).map_err(|error| error.to_string())?;
    std::fs::write(tools_dir.join("office-mcp.ps1"), include_str!("../resources/office-mcp.ps1")).map_err(|error| error.to_string())?;
    let team_dir = if agent.is_some() || task_id.is_some() {
        let directory = state.data_dir.join("team").join(&id);
        std::fs::create_dir_all(directory.join("requests")).map_err(|error| error.to_string())?;
        std::fs::create_dir_all(directory.join("responses")).map_err(|error| error.to_string())?;
        Some(directory)
    } else { None };
    let team_files = if let (Some(task_id), Some(directory)) = (&task_id, &team_dir) {
        let inbox = directory.join("inbox.txt");
        let outbox = directory.join("outbox.jsonl");
        std::fs::write(&inbox, task_context(&state, task_id)?).map_err(|error| error.to_string())?;
        std::fs::write(&outbox, "").map_err(|error| error.to_string())?;
        Some((task_id.clone(), inbox, outbox))
    } else { None };
    let mut opencode_config = None;
    let mut command = if cfg!(windows) {
        let mut shell = CommandBuilder::new("powershell.exe");
        shell.args(["-NoLogo", "-NoProfile", "-NoExit", "-ExecutionPolicy", "RemoteSigned"]);
        if let Some(cli) = cli {
            let mut args = Vec::<String>::new();
            if let (Some(_), Some(directory)) = (&agent, &team_dir) {
                let name = Path::new(&cli).file_stem().and_then(|stem| stem.to_str()).unwrap_or(&cli).to_ascii_lowercase();
                let mcp_args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-Command", "& $env:HAPPY_OFFICE_MCP_SCRIPT"];
                let team_path = directory.to_string_lossy().into_owned();
                match name.as_str() {
                    "codex" => {
                        for setting in [
                            "mcp_servers.happy_office.command='powershell.exe'".into(),
                            format!("mcp_servers.happy_office.args=[{}]", mcp_args.iter().map(|arg| format!("'{}'", arg)).collect::<Vec<_>>().join(",")),
                            "mcp_servers.happy_office.tool_timeout_sec=600".into(),
                        ] { args.extend(["-c".into(), setting]); }
                    }
                    "claude" => {
                        let config = directory.join("claude-mcp.json");
                        std::fs::write(&config, json!({ "mcpServers": { "happy_office": {
                            "command": "powershell.exe", "args": mcp_args,
                        } } }).to_string()).map_err(|error| error.to_string())?;
                        args.extend(["--mcp-config".into(), config.to_string_lossy().into_owned()]);
                    }
                    "opencode" => {
                        let mut config = std::env::var("OPENCODE_CONFIG_CONTENT").ok()
                            .map(|value| serde_json::from_str::<serde_json::Value>(&value).map_err(|error| error.to_string()))
                            .transpose()?.unwrap_or_else(|| json!({}));
                        if !config.is_object() { return Err("OPENCODE_CONFIG_CONTENT must contain a JSON object".into()); }
                        let mcp = config.as_object_mut().unwrap().entry("mcp").or_insert_with(|| json!({}));
                        let servers = mcp.as_object_mut().ok_or("OpenCode mcp config must be an object")?
                            .entry("servers").or_insert_with(|| json!({}));
                        servers.as_object_mut().ok_or("OpenCode mcp.servers config must be an object")?
                            .insert("happy_office".into(), json!({
                            "type": "local", "command": ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-Command", "& $env:HAPPY_OFFICE_MCP_SCRIPT"],
                            "environment": { "HAPPY_OFFICE_TEAM_DIR": team_path, "HAPPY_OFFICE_MCP_SCRIPT": tools_dir.join("office-mcp.ps1").to_string_lossy(), "HAPPY_OFFICE_DEPARTMENTS": office_departments }, "codemode": false,
                            "timeout": { "execution": 600000 }
                        }));
                        opencode_config = Some(config.to_string());
                        args.push("--standalone".into());
                    }
                    _ => {}
                }
            }
            shell.arg("-Command");
            let arguments = args.iter().map(|argument| format!("'{}'", argument.replace('\'', "''"))).collect::<Vec<_>>().join(" ");
            shell.arg(format!("& '{}' {arguments}", cli.replace('\'', "''")));
        }
        shell
    } else if let Some(cli) = cli {
        CommandBuilder::new(cli)
    } else {
        CommandBuilder::new(std::env::var("SHELL").unwrap_or_else(|_| "sh".into()))
    };
    command.cwd(&cwd);
    command.env("PATH", shared_path);
    command.env("NPM_CONFIG_PREFIX", install_dir);
    command.env("HAPPY_OFFICE_DEPARTMENTS", office_departments);
    if let Some(config) = opencode_config { command.env("OPENCODE_CONFIG_CONTENT", config); }
    if let Some(directory) = &team_dir { command.env("HAPPY_OFFICE_TEAM_DIR", directory); }
    if agent.is_some() { command.env("HAPPY_OFFICE_MCP_SCRIPT", tools_dir.join("office-mcp.ps1")); }
    if let Some((task_id, inbox, outbox)) = &team_files {
        command.env("HAPPY_OFFICE_TASK_ID", task_id);
        command.env("HAPPY_OFFICE_INBOX", inbox);
        command.env("HAPPY_OFFICE_OUTBOX", outbox);
    }
    let pair = native_pty_system().openpty(pty_size(rows, cols)).map_err(|error| error.to_string())?;
    let mut child = pair.slave.spawn_command(command).map_err(|error| format!("Could not open CLI: {error}"))?;
    let mut reader = match pair.master.try_clone_reader() {
        Ok(reader) => reader,
        Err(error) => {
            let _ = child.kill();
            return Err(error.to_string());
        }
    };
    let writer = match pair.master.take_writer() {
        Ok(writer) => writer,
        Err(error) => {
            let _ = child.kill();
            return Err(error.to_string());
        }
    };
    let killer = child.clone_killer();
    drop(pair.slave);
    {
        let mut sessions = state.terminals.lock().map_err(|error| error.to_string())?;
        let still_exists = (|| -> Result<bool, String> {
            if let Some(agent) = &agent {
                if state.store.get::<Agent>("agent", &agent.id)?.is_none() { return Ok(false); }
            }
            if let Some(task_id) = &task_id {
                if state.store.get::<Task>("task", task_id)?.is_none() { return Ok(false); }
            }
            Ok(true)
        })();
        if !matches!(&still_exists, Ok(true)) {
            let _ = child.kill();
            return Err(still_exists.err().unwrap_or_else(|| "Agent or task was deleted while opening this terminal".into()));
        }
        match sessions.entry(id.clone()) {
            Entry::Occupied(_) => {
                let _ = child.kill();
                return Err("Terminal already open".into());
            }
            Entry::Vacant(slot) => { slot.insert(TerminalSession {
                master: pair.master, writer, killer,
                agent_id: agent.as_ref().map(|agent| agent.id.clone()),
                task_id: task_id.clone(),
            }); }
        }
    }
    let output_app = app.clone();
    let output_id = id.clone();
    std::thread::spawn(move || {
        let mut buffer = [0_u8; 8192];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(count) => { let _ = output_app.emit("terminal-output", TerminalOutput { id: output_id.clone(), bytes: buffer[..count].to_vec() }); }
            }
        }
    });
    if let Some((task_id, inbox, outbox)) = team_files {
        watch_team(app.clone(), state.inner().clone(), id.clone(), task_id, agent.clone(), inbox, outbox);
    }
    if let (Some(agent), Some(directory)) = (agent, team_dir) {
        watch_delegations(app.clone(), state.inner().clone(), id.clone(), agent, directory);
    }
    let wait_state = state.inner().clone();
    std::thread::spawn(move || {
        let exit_code = child.wait().ok().map(|status| status.exit_code());
        let removed = wait_state.terminals.lock().ok().and_then(|mut sessions| sessions.remove(&id));
        drop(removed);
        let _ = app.emit("terminal-exit", TerminalExit { id, exit_code });
    });
    Ok(cwd.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn write_terminal(state: State<'_, Arc<OfficeState>>, id: String, data: String) -> Result<(), String> {
    let mut sessions = state.terminals.lock().map_err(|error| error.to_string())?;
    let session = sessions.get_mut(&id).ok_or("Terminal has closed")?;
    session.writer.write_all(data.as_bytes()).map_err(|error| error.to_string())
}

#[tauri::command]
pub fn resize_terminal(state: State<'_, Arc<OfficeState>>, id: String, rows: u16, cols: u16) -> Result<(), String> {
    let sessions = state.terminals.lock().map_err(|error| error.to_string())?;
    let session = sessions.get(&id).ok_or("Terminal has closed")?;
    session.master.resize(pty_size(rows, cols)).map_err(|error| error.to_string())
}

#[tauri::command]
pub fn close_terminal(state: State<'_, Arc<OfficeState>>, id: String) -> Result<(), String> {
    let removed = state.terminals.lock().map_err(|error| error.to_string())?.remove(&id);
    drop(removed);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{accept_team_posts, find_cli, pty_size, shared_cli_environment, task_context};
    use crate::store::Store;
    use crate::OfficeState;
    use std::collections::{HashMap, HashSet};
    use std::sync::Mutex;
    use tokio::sync::Notify;

    #[test]
    fn terminal_size_is_bounded() {
        let size = pty_size(0, 1000);
        assert_eq!((size.rows, size.cols), (2, 400));
    }

    #[test]
    fn cli_install_is_shared_with_every_session() {
        let data_dir = std::env::temp_dir().join(format!("happy-office-cli-{}", crate::new_id()));
        let (install_dir, path) = shared_cli_environment(&data_dir).unwrap();
        let entries = std::env::split_paths(&path).collect::<Vec<_>>();
        assert_eq!(install_dir, data_dir.join("cli-install"));
        assert!(install_dir.is_dir());
        assert_eq!(entries[0], data_dir.join("cli-tools"));
        assert_eq!(entries[1], if cfg!(windows) { install_dir.clone() } else { install_dir.join("bin") });
        std::fs::remove_dir(data_dir.join("cli-tools")).unwrap();
        std::fs::remove_dir(install_dir).unwrap();
        std::fs::remove_dir(data_dir).unwrap();
    }

    #[test]
    fn finds_a_cli_in_the_shared_install_folder() {
        let data_dir = std::env::temp_dir().join(format!("happy-office-discovery-{}", crate::new_id()));
        let (install_dir, path) = shared_cli_environment(&data_dir).unwrap();
        let bin_dir = if cfg!(windows) { install_dir.clone() } else { install_dir.join("bin") };
        std::fs::create_dir_all(&bin_dir).unwrap();
        let cli = bin_dir.join(if cfg!(windows) { "codex.ps1" } else { "codex" });
        std::fs::write(&cli, "test").unwrap();
        assert_eq!(find_cli("codex", &path), Some(cli.clone()));
        assert_eq!(find_cli("codex; other", &path), None);
        std::fs::remove_file(cli).unwrap();
        if !cfg!(windows) { std::fs::remove_dir(&bin_dir).unwrap(); }
        std::fs::remove_dir(data_dir.join("cli-tools")).unwrap();
        std::fs::remove_dir(install_dir).unwrap();
        std::fs::remove_dir(data_dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn installed_cli_is_callable_in_every_windows_terminal() {
        let data_dir = std::env::temp_dir().join(format!("happy-office-shell-{}", crate::new_id()));
        let (install_dir, path) = shared_cli_environment(&data_dir).unwrap();
        let probe = install_dir.join("happy-office-probe.ps1");
        std::fs::write(&probe, "Write-Output ready").unwrap();
        let output = std::process::Command::new("powershell.exe")
            .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned",
                   "-Command", "& happy-office-probe"])
            .env("PATH", path)
            .output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        assert!(String::from_utf8_lossy(&output.stdout).contains("ready"));
        std::fs::remove_file(probe).unwrap();
        std::fs::remove_dir(data_dir.join("cli-tools")).unwrap();
        std::fs::remove_dir(install_dir).unwrap();
        std::fs::remove_dir(data_dir).unwrap();
    }

    #[test]
    fn team_posts_arrive_once_and_appear_in_context() {
        let path = std::env::temp_dir().join(format!("happy-office-team-{}.jsonl", crate::new_id()));
        let state = OfficeState {
            store: Store::open(std::path::Path::new(":memory:")).unwrap(),
            hire_lock: Mutex::new(()), active: Mutex::new(HashMap::new()),
            active_tasks: Mutex::new(HashSet::new()), canceled_tasks: Mutex::new(HashSet::new()), run_count: Mutex::new(0),
            run_available: Notify::new(), data_dir: std::env::temp_dir(),
            terminals: Mutex::new(HashMap::new()),
        };
        let task = crate::model::Task {
            id: "task-1".into(), title: "Review".into(), prompt: "Check the code".into(),
            status: "running".into(), department: None, owner_department_id: None, assigned_agent_id: None, round: 0,
            created_at: crate::now(), updated_at: crate::now(),
        };
        state.store.put("task", &task.id, &task).unwrap();
        std::fs::write(&path, "{\"body\":\"Hello team\"}\n{\"body\":\"partial").unwrap();
        let mut processed = 0;
        assert_eq!(accept_team_posts(&state, &task.id, None, &path, &mut processed).unwrap(), 1);
        assert_eq!(accept_team_posts(&state, &task.id, None, &path, &mut processed).unwrap(), 0);
        std::fs::write(&path, "{\"body\":\"Hello team\"}\n{\"body\":\"partial\"}\n").unwrap();
        assert_eq!(accept_team_posts(&state, &task.id, None, &path, &mut processed).unwrap(), 1);
        let context = task_context(&state, &task.id).unwrap();
        assert!(context.contains("Hello team") && context.contains("partial"));
        assert_eq!(state.store.list::<crate::model::TaskMessage>("message").unwrap().len(), 2);
        std::fs::remove_file(path).unwrap();
    }

}
