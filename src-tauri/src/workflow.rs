use crate::model::{Agent, BrainDoc, Department, Harness, Run, Task, TaskMessage};
use crate::{changed, new_id, now, OfficeState};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Command as GitCommand;
use std::sync::Arc;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

struct RunSlot(Arc<OfficeState>);

impl Drop for RunSlot {
    fn drop(&mut self) {
        if let Ok(mut count) = self.0.run_count.lock() {
            *count = count.saturating_sub(1);
        }
        self.0.run_available.notify_waiters();
    }
}

fn task_stopped(state: &Arc<OfficeState>, task_id: &str) -> Result<bool, String> {
    Ok(state.canceled_tasks.lock().map_err(|error| error.to_string())?.contains(task_id))
}

async fn acquire_slot(state: &Arc<OfficeState>, task_id: &str) -> Result<RunSlot, String> {
    loop {
        if task_stopped(state, task_id)? { return Err("Run canceled".into()); }
        let notified = state.run_available.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let limit = state
            .store
            .get_setting("max_concurrent_runs")?
            .and_then(|value| value.as_u64())
            .unwrap_or(2) as usize;
        {
            let mut count = state.run_count.lock().map_err(|error| error.to_string())?;
            if *count < limit {
                *count += 1;
                return Ok(RunSlot(state.clone()));
            }
        }
        notified.await;
    }
}

fn update_task(
    app: &AppHandle,
    state: &Arc<OfficeState>,
    task: &mut Task,
    status: &str,
    department: Option<&str>,
) -> Result<(), String> {
    let canceled = state.canceled_tasks.lock().map_err(|error| error.to_string())?;
    if status != "canceled" && canceled.contains(&task.id) { return Err("Run canceled".into()); }
    task.status = status.into();
    task.department = department
        .map(str::to_owned)
        .or_else(|| task.department.clone());
    task.updated_at = now();
    state.store.put("task", &task.id, task)?;
    drop(canceled);
    changed(app);
    Ok(())
}

fn add_message(
    app: &AppHandle,
    state: &Arc<OfficeState>,
    task_id: &str,
    agent: Option<&Agent>,
    recipient: Option<&str>,
    body: &str,
    kind: &str,
) -> Result<(), String> {
    let message = TaskMessage {
        id: new_id(),
        task_id: task_id.into(),
        from_agent_id: agent.map(|agent| agent.id.clone()),
        from_name: agent
            .map(|agent| agent.name.clone())
            .unwrap_or_else(|| "Office".into()),
        recipient_department: recipient.map(str::to_owned),
        body: body.trim().chars().take(12_000).collect(),
        kind: kind.into(),
        created_at: now(),
    };
    state.store.put("message", &message.id, &message)?;
    changed(app);
    Ok(())
}

pub fn kickoff(app: AppHandle, state: Arc<OfficeState>, task_id: String) -> Result<(), String> {
    let mut task = {
        let mut active = state
            .active_tasks
            .lock()
            .map_err(|error| error.to_string())?;
        let mut task = state
            .store
            .get::<Task>("task", &task_id)?
            .ok_or("Task was not found")?;
        if !active.insert(task_id.clone()) {
            return Err("Task is already running".into());
        }
        state.canceled_tasks.lock().map_err(|error| error.to_string())?.remove(&task_id);
        if let Err(error) = update_task(&app, &state, &mut task, "queued", None) {
            active.remove(&task_id);
            return Err(error);
        }
        task
    };
    tauri::async_runtime::spawn(async move {
        let result = run_workflow(&app, &state, &mut task).await;
        if let Err(error) = result {
            let status = if error == "Run canceled" {
                "canceled"
            } else {
                "blocked"
            };
            let _ = add_message(&app, &state, &task.id, None, None, &error, "system");
            let _ = update_task(&app, &state, &mut task, status, None);
        }
        if let Ok(mut active) = state.active_tasks.lock() {
            if let Ok(mut canceled) = state.canceled_tasks.lock() {
                active.remove(&task_id);
                canceled.remove(&task_id);
            }
        }
        changed(&app);
    });
    Ok(())
}

fn delegation_target(agents: &[Agent], departments: &[Department], source_id: &str, requested: &str) -> Result<(Agent, Department, bool), String> {
    let requested = requested.trim();
    let department = departments.iter().find(|department| department.id.eq_ignore_ascii_case(requested) || department.name.eq_ignore_ascii_case(requested));
    let direct = if department.is_some() { None } else {
        agents.iter().find(|agent| agent.id.eq_ignore_ascii_case(requested) || agent.name.eq_ignore_ascii_case(requested))
    };
    let agent = direct.or_else(|| department.and_then(|department| {
        agents.iter().find(|agent| agent.department.eq_ignore_ascii_case(&department.name) && agent.role == "senior" && agent.harness_id.is_some())
            .or_else(|| agents.iter().find(|agent| agent.department.eq_ignore_ascii_case(&department.name) && agent.harness_id.is_some()))
    })).ok_or_else(|| format!("No configured agent or department named '{requested}'"))?;
    if agent.id == source_id { return Err("Choose another agent for delegation".into()); }
    if agent.harness_id.is_none() { return Err(format!("Set {}'s CLI command before delegating", agent.name)); }
    let department = departments.iter().find(|department| department.name.eq_ignore_ascii_case(&agent.department))
        .ok_or("The target agent's department no longer exists")?;
    Ok((agent.clone(), department.clone(), direct.is_some()))
}

pub fn delegate_task(app: AppHandle, state: Arc<OfficeState>, source: &Agent, target: &str,
                     instruction: &str, response_path: PathBuf) -> Result<(), String> {
    let instruction = instruction.trim();
    if instruction.is_empty() || instruction.len() > 10_000 { return Err("Enter a delegation task under 10,000 characters".into()); }
    let agents = state.store.list::<Agent>("agent")?;
    let departments = state.store.list::<Department>("department")?;
    let (agent, department, direct_agent) = delegation_target(&agents, &departments, &source.id, target)?;
    let task = Task {
        id: new_id(), title: instruction.lines().next().unwrap_or("Delegated task").chars().take(72).collect(),
        prompt: instruction.into(), status: "running".into(), department: Some(department.name.clone()),
        owner_department_id: Some(department.id.clone()), assigned_agent_id: direct_agent.then(|| agent.id.clone()), round: 0,
        created_at: now(), updated_at: now(),
    };
    state.store.put("task", &task.id, &task)?;
    let message = TaskMessage {
        id: new_id(), task_id: task.id.clone(), from_agent_id: Some(source.id.clone()),
        from_name: source.name.clone(), recipient_department: Some(department.name.clone()),
        body: instruction.into(), kind: "delegation".into(), created_at: now(),
    };
    state.store.put("message", &message.id, &message)?;
    state.active_tasks.lock().map_err(|error| error.to_string())?.insert(task.id.clone());
    changed(&app);
    let source_name = source.name.clone();
    let delegated_instruction = instruction.to_string();
    tauri::async_runtime::spawn(async move {
        let result = async {
            if task_stopped(&state, &task.id)? { return Err("Run canceled".into()); }
            let workspace = task_workspace_or_scratch(&app, &state, &task.id)?;
            if direct_agent {
                let prompt = format!("ROLE: {} {}\nASSIGNED BY: {}\nTASK ID: {}\n\n{}\n\nComplete this delegated task and report the result. If no project folder was selected, use only the empty task workspace. If an action needs approval, stop and report that you need the user to run it interactively.",
                    agent.role, department.name, source_name, task.id, base_context(&state, &task)?);
                run_agent(&app, &state, &task, &agent, &workspace, &prompt).await
            } else {
                run_department(&app, &state, &task, &department.name, &workspace,
                    &format!("\nASSIGNED BY: {}\nHANDOFF INSTRUCTION:\n{}", source_name, delegated_instruction), None).await
            }
        }.await;
        let mut finished = task;
        if let Ok(canceled) = state.canceled_tasks.lock() {
            finished.status = if canceled.contains(&finished.id) || result.as_ref().err().is_some_and(|error| error == "Run canceled") {
                "canceled"
            } else if result.is_ok() { "done" } else { "blocked" }.into();
            finished.updated_at = now();
            let _ = state.store.put("task", &finished.id, &finished);
        }
        let reply = match result {
            Ok(output) => json!({ "ok": true, "taskId": finished.id, "result": truncate(&output, 30_000) }),
            Err(error) => json!({ "ok": false, "taskId": finished.id, "result": error }),
        };
        let _ = add_message(&app, &state, &finished.id, Some(&agent), None,
            reply["result"].as_str().unwrap_or("No result"), "result");
        if let Ok(mut active) = state.active_tasks.lock() {
            if let Ok(mut canceled) = state.canceled_tasks.lock() {
                active.remove(&finished.id);
                canceled.remove(&finished.id);
            }
        }
        let temporary = response_path.with_extension("tmp");
        if std::fs::write(&temporary, reply.to_string()).is_ok() { let _ = std::fs::rename(&temporary, &response_path); }
        changed(&app);
    });
    Ok(())
}

async fn run_workflow(
    app: &AppHandle,
    state: &Arc<OfficeState>,
    task: &mut Task,
) -> Result<(), String> {
    let departments = state.store.list::<Department>("department")?;
    let assigned_agent = task.assigned_agent_id.as_ref()
        .map(|id| state.store.get::<Agent>("agent", id)?
            .ok_or_else(|| "The assigned agent no longer exists".to_string()))
        .transpose()?;
    if assigned_agent.as_ref().is_some_and(|agent| agent.harness_id.is_none()) {
        return Err("Set the assigned agent's CLI command before running this task".into());
    }
    let requested = if let Some(agent) = &assigned_agent {
        let department = departments.iter()
            .find(|department| department.name.eq_ignore_ascii_case(&agent.department))
            .ok_or("The assigned agent's department no longer exists")?;
        task.owner_department_id = Some(department.id.clone());
        Some(department.name.clone())
    } else {
        task.owner_department_id.as_ref()
            .map(|id| departments.iter().find(|department| &department.id == id)
            .map(|department| department.name.clone())
            .ok_or_else(|| "The task's department no longer exists".to_string()))
            .transpose()?
    };
    update_task(app, state, task, "running", Some(requested.as_deref().unwrap_or("Manager")))?;
    if requested.as_deref().is_none_or(|name| name.eq_ignore_ascii_case("Manager")) {
        return run_manager_workflow(app, state, task, &departments).await;
    }
    let target = requested.ok_or("Choose a department or agent for this task")?;
    if task.owner_department_id.is_none() {
        task.owner_department_id = departments.iter()
            .find(|department| department.name.eq_ignore_ascii_case(&target))
            .map(|department| department.id.clone());
    }
    update_task(app, state, task, "running", Some(&target))?;

    let workspace = task_workspace_or_scratch(app, state, &task.id)?;
    let mut department = target.clone();
    let mut last_work_output = String::new();
    loop {
        let is_qa = department.eq_ignore_ascii_case("QA");
        let evidence = if is_qa {
            format!(
                "\nGIT STATUS AND DIFF:\n{}\n\nPRIOR AGENT OUTPUT:\n{}",
                git_evidence(&workspace),
                truncate(&last_work_output, 30_000)
            )
        } else {
            String::new()
        };
        let direct_agent_id = if department.eq_ignore_ascii_case(&target) { task.assigned_agent_id.as_deref() } else { None };
        let output = run_department(app, state, task, &department, &workspace, &evidence, direct_agent_id).await?;
        if is_qa {
            let verdict = json_response(&output).and_then(|value| {
                value
                    .get("result")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            });
            match verdict.as_deref() {
                Some("pass") => {
                    add_message(app, state, &task.id, None, None, "QA passed the task.", "complete")?;
                    update_task(app, state, task, "done", Some("QA"))?;
                    return Ok(());
                }
                Some("fail") => {
                    last_work_output = output;
                    task.round += 1;
                    state.store.put("task", &task.id, task)?;
                    if task.round > 2 {
                        return Err("QA found remaining issues after two Dev correction rounds. Review the findings in the task chat".into());
                    }
                    if !departments.iter().any(|item| item.name.eq_ignore_ascii_case("Dev")) {
                        return Err("QA found an issue but there is no Dev department".into());
                    }
                    add_message(app, state, &task.id, None, Some("Dev"), "QA found an issue and sent it to Dev for a fix.", "handoff")?;
                    department = "Dev".into();
                }
                _ => return Err("QA output needs JSON with result set to pass or fail. Review the live terminal output and retry".into()),
            }
        } else if departments
            .iter()
            .any(|item| item.name.eq_ignore_ascii_case("QA"))
        {
            last_work_output = output;
            add_message(
                app,
                state,
                &task.id,
                None,
                Some("QA"),
                &format!("{department} completed its work and sent it to QA."),
                "handoff",
            )?;
            department = "QA".into();
        } else {
            update_task(app, state, task, "done", Some(&department))?;
            return Ok(());
        }
        update_task(app, state, task, "running", Some(&department))?;
    }
}

fn manager_assignments(output: &str, departments: &[Department], agents: &[Agent]) -> Result<Vec<(String, String)>, String> {
    let response = json_response(output).ok_or("Manager did not return a department plan. Review its terminal output and retry")?;
    let entries = response.get("assignments").and_then(Value::as_array)
        .ok_or("Manager plan needs an assignments list")?;
    let mut assignments = Vec::<(String, String)>::new();
    for entry in entries {
        let requested = entry.get("department").and_then(Value::as_str).ok_or("Manager assignment needs a department")?;
        let department = departments.iter().find(|item| item.name.eq_ignore_ascii_case(requested) || item.id.eq_ignore_ascii_case(requested))
            .ok_or_else(|| format!("Manager selected an unknown department: {requested}"))?;
        if department.name.eq_ignore_ascii_case("Manager") ||
            !agents.iter().any(|agent| agent.department.eq_ignore_ascii_case(&department.name) && agent.harness_id.is_some()) {
            return Err(format!("Set a CLI command for a {} agent before Manager assigns it work", department.name));
        }
        if assignments.iter().any(|(name, _)| name == &department.name) {
            return Err(format!("Manager assigned {} more than once", department.name));
        }
        let instruction = entry.get("instruction").and_then(Value::as_str).unwrap_or("").trim();
        if instruction.is_empty() { return Err(format!("Manager needs an instruction for {}", department.name)); }
        assignments.push((department.name.clone(), instruction.into()));
    }
    if assignments.is_empty() { return Err("Manager did not assign any department".into()); }
    if let Some(index) = assignments.iter().position(|(name, _)| name.eq_ignore_ascii_case("QA")) {
        let qa = assignments.remove(index);
        assignments.push(qa);
    } else if departments.iter().any(|item| item.name.eq_ignore_ascii_case("QA")) &&
        agents.iter().any(|agent| agent.department.eq_ignore_ascii_case("QA") && agent.harness_id.is_some()) {
        assignments.push(("QA".into(), "Verify the completed task and report pass or fail with details.".into()));
    }
    Ok(assignments)
}

async fn run_manager_workflow(app: &AppHandle, state: &Arc<OfficeState>, task: &mut Task,
                              departments: &[Department]) -> Result<(), String> {
    let manager_department = departments.iter().find(|item| item.name.eq_ignore_ascii_case("Manager"))
        .ok_or("The Manager department is missing")?;
    let agents = state.store.list::<Agent>("agent")?;
    let manager = agents.iter().find(|agent| agent.id == "office-manager" && agent.department.eq_ignore_ascii_case("Manager") && agent.role == "senior")
        .or_else(|| agents.iter().find(|agent| agent.department.eq_ignore_ascii_case("Manager") && agent.role == "senior"))
        .ok_or("Hire a Manager before assigning work")?;
    if manager.harness_id.is_none() { return Err("Set Manager's CLI command in Setup before assigning work".into()); }
    let available = departments.iter().filter(|department| !department.name.eq_ignore_ascii_case("Manager") &&
        agents.iter().any(|agent| agent.department.eq_ignore_ascii_case(&department.name) && agent.harness_id.is_some()))
        .map(|department| department.name.as_str()).collect::<Vec<_>>();
    if available.is_empty() { return Err("Set a CLI command for at least one department agent before assigning work".into()) }
    task.owner_department_id = Some(manager_department.id.clone());
    update_task(app, state, task, "running", Some("Manager"))?;
    let workspace = task_workspace_or_scratch(app, state, &task.id)?;
    let prompt = format!(
        "ROLE: OFFICE MANAGER\nTASK ID: {}\nYou are the user's point of contact. Break the user's request into clear assignments for one or more relevant departments. Available configured departments: {}. Choose only from this list. Department seniors choose their own workers. Include every department needed for this task; QA reviews the finished work last when available. Reply with one JSON object: {{\"assignments\":[{{\"department\":\"{}\",\"instruction\":\"specific work\"}}]}}. Do not do the departments' work yourself.\n\n{}",
        task.id, available.join(", "), available[0], base_context(state, task)?);
    let plan = run_agent(app, state, task, manager, &workspace, &prompt).await?;
    let assignments = manager_assignments(&plan, departments, &agents)?;
    add_message(app, state, &task.id, Some(manager), None,
        &format!("Manager assigned work to {}.", assignments.iter().map(|(name, _)| name.as_str()).collect::<Vec<_>>().join(", ")),
        "route")?;
    let mut results = Vec::<String>::new();
    for (department, instruction) in assignments {
        update_task(app, state, task, "running", Some(&department))?;
        add_message(app, state, &task.id, Some(manager), Some(&department), &instruction, "handoff")?;
        let evidence = format!("\nMANAGER ASSIGNMENT:\n{}\n\nPRIOR DEPARTMENT RESULTS:\n{}\n\nGIT STATUS AND DIFF:\n{}",
            instruction, truncate(&results.join("\n\n"), 30_000), git_evidence(&workspace));
        let mut output = run_department(app, state, task, &department, &workspace, &evidence, None).await?;
        results.push(format!("{department}:\n{output}"));
        if department.eq_ignore_ascii_case("QA") {
            loop {
                match json_response(&output).and_then(|value| value.get("result").and_then(Value::as_str).map(str::to_owned)).as_deref() {
                    Some("pass") => break,
                    Some("fail") => {
                        task.round += 1;
                        state.store.put("task", &task.id, task)?;
                        if task.round > 2 { return Err("QA found remaining issues after two Dev correction rounds. Review the task chat".into()); }
                        if !agents.iter().any(|agent| agent.department.eq_ignore_ascii_case("Dev") && agent.harness_id.is_some()) {
                            return Err("QA found an issue but no Dev agent has a CLI command".into());
                        }
                        add_message(app, state, &task.id, None, Some("Dev"), "QA found an issue and sent it to Dev for a fix.", "handoff")?;
                        update_task(app, state, task, "running", Some("Dev"))?;
                        let fix = run_department(app, state, task, "Dev", &workspace,
                            &format!("\nQA FINDINGS TO FIX:\n{}", truncate(&output, 30_000)), None).await?;
                        results.push(format!("Dev correction:\n{fix}"));
                        update_task(app, state, task, "running", Some("QA"))?;
                        output = run_department(app, state, task, "QA", &workspace,
                            &format!("\nVERIFY THE DEV CORRECTION:\n{}\n\nGIT STATUS AND DIFF:\n{}", truncate(&fix, 30_000), git_evidence(&workspace)), None).await?;
                        results.push(format!("QA recheck:\n{output}"));
                    }
                    _ => return Err("QA output needs JSON with result pass or fail. Review its terminal output and retry".into()),
                }
            }
        }
    }
    update_task(app, state, task, "running", Some("Manager"))?;
    let report = run_agent(app, state, task, manager, &workspace,
        &format!("ROLE: OFFICE MANAGER\nTASK ID: {}\nReport the completed department work to the user. Give a concise, honest summary and mention any unfinished work. Reply with one JSON object {{\"summary\":\"your report\"}}.\n\nDEPARTMENT RESULTS:\n{}\n\n{}",
            task.id, truncate(&results.join("\n\n"), 40_000), base_context(state, task)?)).await?;
    add_message(app, state, &task.id, Some(manager), None, &response_summary(&report), "complete")?;
    update_task(app, state, task, "done", Some("Manager"))?;
    Ok(())
}

fn base_context(state: &Arc<OfficeState>, task: &Task) -> Result<String, String> {
    let docs = state
        .store
        .list::<BrainDoc>("brain_doc")?
        .into_iter()
        .map(|doc| format!("### {} ({})\n{}", doc.name, doc.kind, doc.content))
        .collect::<Vec<_>>()
        .join("\n\n");
    let history = state
        .store
        .list::<TaskMessage>("message")?
        .into_iter()
        .filter(|message| message.task_id == task.id)
        .map(|message| format!("{}: {}", message.from_name, message.body))
        .collect::<Vec<_>>()
        .join("\n");
    Ok(format!(
        "TASK ID: {}\nTASK: {}\n\nBRAIN RULES AND SKILLS:\n{}\n\nTASK CHAT AND HANDOFFS:\n{}",
        task.id, task.prompt, docs, history,
    ))
}

fn response_summary(output: &str) -> String {
    if let Some(value) = json_response(output) {
        let summary = value
            .get("summary")
            .or_else(|| value.get("reason"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let issue = value.get("issue").and_then(Value::as_str).unwrap_or("");
        let combined = format!("{} {}", summary, issue).trim().to_string();
        if !combined.is_empty() {
            return truncate(&combined, 2000);
        }
    }
    truncate(output.trim(), 1200)
}

fn truncate(input: &str, max_chars: usize) -> String {
    let count = input.chars().count();
    if count <= max_chars {
        return input.into();
    }
    input.chars().skip(count - max_chars).collect()
}

fn json_response(output: &str) -> Option<Value> {
    if let Ok(value) = serde_json::from_str::<Value>(output.trim()) {
        return Some(value);
    }
    let mut last = None;
    let mut consumed_until = 0;
    for (start, _) in output.match_indices('{') {
        if start < consumed_until { continue; }
        let mut values = serde_json::Deserializer::from_str(&output[start..]).into_iter::<Value>();
        if let Some(Ok(value)) = values.next() {
            if value.is_object() {
                consumed_until = start + values.byte_offset();
                last = Some(value);
            }
        }
    }
    last
}

fn git_command(project: &Path, args: &[&str]) -> Result<std::process::Output, String> {
    GitCommand::new("git")
        .arg("-C")
        .arg(project)
        .args(args)
        .env("GIT_PAGER", "cat")
        .output()
        .map_err(|error| error.to_string())
}

fn task_workspace(
    app: &AppHandle,
    state: &Arc<OfficeState>,
    project: &Path,
    task_id: &str,
) -> Result<PathBuf, String> {
    let is_git = git_command(project, &["rev-parse", "--is-inside-work-tree"])
        .is_ok_and(|output| output.status.success());
    if !is_git {
        return Ok(project.to_path_buf());
    }
    let root_output = git_command(project, &["rev-parse", "--show-toplevel"])?;
    if !root_output.status.success() {
        return Ok(project.to_path_buf());
    }
    let root = PathBuf::from(String::from_utf8_lossy(&root_output.stdout).trim());
    let worktree = state.data_dir.join("worktrees").join(task_id);
    if worktree.exists() {
        let status = git_command(&worktree, &["rev-parse", "--is-inside-work-tree"])?;
        if status.status.success() {
            return Ok(worktree);
        }
        return Err("The task worktree path exists but is not a Git worktree. Move it aside before retrying".into());
    }
    if let Ok(status) = git_command(project, &["status", "--porcelain"]) {
        if status.status.success() && !status.stdout.is_empty() {
            add_message(app, state, task_id, None, None,
                "The selected project has uncommitted changes. This task worktree starts from HEAD, so commit or copy those changes if this task needs them.",
                "notice")?;
        }
    }
    std::fs::create_dir_all(worktree.parent().ok_or("Invalid worktree path")?)
        .map_err(|error| error.to_string())?;
    let branch = format!("office/task-{task_id}");
    let output = GitCommand::new("git")
        .arg("-C")
        .arg(&root)
        .arg("worktree")
        .arg("add")
        .arg("-b")
        .arg(&branch)
        .arg(&worktree)
        .arg("HEAD")
        .output()
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(format!(
            "Could not create task worktree: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    add_message(app, state, task_id, None, None,
        &format!("Task Git worktree: {}. Changes are on branch {} for you to review and merge when ready.", worktree.display(), branch),
        "worktree")?;
    Ok(worktree)
}

fn task_workspace_or_scratch(app: &AppHandle, state: &Arc<OfficeState>, task_id: &str) -> Result<PathBuf, String> {
    let project = state.store.get_setting("project_path")?
        .and_then(|value| value.as_str().map(PathBuf::from)).filter(|path| path.is_dir());
    if let Some(project) = project { return task_workspace(app, state, &project, task_id); }
    let scratch = state.data_dir.join("scratch").join(task_id);
    std::fs::create_dir_all(&scratch).map_err(|error| error.to_string())?;
    Ok(scratch)
}

fn git_evidence(workspace: &Path) -> String {
    let status = git_command(workspace, &["status", "--short"]);
    let diff = git_command(workspace, &["diff", "HEAD"]);
    let untracked = git_command(workspace, &["ls-files", "--others", "--exclude-standard"]);
    match (status, diff, untracked) {
        (Ok(status), Ok(diff), Ok(untracked))
            if status.status.success() && diff.status.success() && untracked.status.success() =>
        {
            let untracked_files = String::from_utf8_lossy(&untracked.stdout);
            let mut new_file_content = String::new();
            for relative in untracked_files.lines().take(12) {
                let path = workspace.join(relative);
                if let (Ok(root), Ok(file)) = (workspace.canonicalize(), path.canonicalize()) {
                    if file.starts_with(root) {
                        if let Ok(contents) = std::fs::read_to_string(&file) {
                            new_file_content.push_str(&format!(
                                "\nNew file {}:\n{}\n",
                                relative,
                                truncate(&contents, 8_000)
                            ));
                        }
                    }
                }
            }
            format!(
                "Files (including untracked; inspect them directly):\n{}\nDiff:\n{}\nUntracked file contents:\n{}",
                String::from_utf8_lossy(&status.stdout),
                truncate(&String::from_utf8_lossy(&diff.stdout), 80_000),
                new_file_content,
            )
        }
        _ => "Git evidence unavailable. Inspect the project files directly.".into(),
    }
}

pub(crate) fn annex_for_hire(
    state: &Arc<OfficeState>,
    department: &str,
    headcount_after_hire: usize,
) -> Result<Option<Value>, String> {
    let mut layout = state
        .store
        .get_setting("layout")?
        .unwrap_or(json!({ "rooms": [] }));
    let rooms = layout
        .get_mut("rooms")
        .and_then(Value::as_array_mut)
        .ok_or("Office layout has no rooms array")?;
    let capacity: usize = rooms
        .iter()
        .filter(|room| room.get("kind").and_then(Value::as_str) == Some("department"))
        .filter(|room| {
            room.get("name")
                .and_then(Value::as_str)
                .is_some_and(|name| name.eq_ignore_ascii_case(department))
        })
        .map(|room| room.get("desks").and_then(Value::as_u64).unwrap_or(0) as usize)
        .sum();
    if capacity >= headcount_after_hire {
        return Ok(None);
    }
    let right_edge = rooms
        .iter()
        .map(|room| {
            room.get("x").and_then(Value::as_f64).unwrap_or(0.0)
                + room.get("width").and_then(Value::as_f64).unwrap_or(8.0) / 2.0
        })
        .fold(-4.0_f64, f64::max);
    let row = rooms
        .iter()
        .find(|room| {
            room.get("kind").and_then(Value::as_str) == Some("department")
                && room
                    .get("name")
                    .and_then(Value::as_str)
                    .is_some_and(|name| name.eq_ignore_ascii_case(department))
        })
        .or_else(|| {
            rooms
                .iter()
                .find(|room| room.get("kind").and_then(Value::as_str) == Some("department"))
        });
    let z = row
        .and_then(|room| room.get("z"))
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let depth = row
        .and_then(|room| room.get("depth"))
        .and_then(Value::as_f64)
        .unwrap_or(6.0);
    let width = 8.0;
    rooms.push(json!({
        "id": new_id(),
        "name": department,
        "kind": "department",
        "x": right_edge + width / 2.0,
        "z": z,
        "width": width,
        "depth": depth,
        "desks": 3,
    }));
    Ok(Some(layout))
}

async fn run_department(
    app: &AppHandle,
    state: &Arc<OfficeState>,
    task: &Task,
    department: &str,
    workspace: &Path,
    evidence: &str,
    direct_agent_id: Option<&str>,
) -> Result<String, String> {
    let agents = state.store.list::<Agent>("agent")?;
    let senior = agents
        .iter()
        .find(|agent| {
            agent.department.eq_ignore_ascii_case(department)
                && agent.role == "senior"
                && agent.harness_id.is_some()
        })
        .cloned();
    let workers = agents
        .iter()
        .filter(|agent| {
            agent.department.eq_ignore_ascii_case(department)
                && agent.role == "worker"
                && agent.harness_id.is_some()
        })
        .cloned()
        .collect::<Vec<_>>();

    let mut selected_workers = if let Some(id) = direct_agent_id {
        vec![(direct_assignee(&agents, department, id)?, String::new())]
    } else if senior.is_none() {
        workers.first().cloned().map(|worker| vec![(worker, String::new())]).unwrap_or_default()
    } else {
        Vec::new()
    };
    let mut instruction = String::new();
    if let Some(senior) = senior.as_ref().filter(|_| direct_agent_id.is_none() && !workers.is_empty()) {
        let worker_list = workers
            .iter()
            .map(|agent| format!("{}: {}", agent.id, agent.name))
            .collect::<Vec<_>>()
            .join("\n");
        let prompt = format!(
            "ROLE: SENIOR {}\nTASK ID: {}\nYou manage the {} department. Choose one or more existing workers for this department task. Reply with one JSON object such as {{\"assignments\":[{{\"agentId\":\"worker id\",\"instruction\":\"specific part\"}}],\"instruction\":\"overall goal\"}}. Omit assignments to do the work yourself. If there are no workers, do the work yourself. Selected workers run in order and share findings through the task chat. Keep each assignment focused.\n\nExisting workers:\n{}\n\n{}{}",
            department.to_uppercase(), task.id, department, worker_list,
            base_context(state, task)?, evidence,
        );
        let senior_output = run_agent(app, state, task, senior, workspace, &prompt).await?;
        let response = json_response(&senior_output).unwrap_or(Value::Null);
        instruction = response
            .get("instruction")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        selected_workers = senior_assignments(&response, &workers)?;
        add_message(
            app,
            state,
            &task.id,
            Some(senior),
            Some(department),
            &format!(
                "Assigned {}. {}",
                if selected_workers.is_empty() { "myself".into() } else {
                    selected_workers.iter().map(|(worker, _)| worker.name.as_str()).collect::<Vec<_>>().join(", ")
                },
                if instruction.is_empty() {
                    response_summary(&senior_output)
                } else {
                    instruction.clone()
                }
            ),
            "assignment",
        )?;
    }

    if selected_workers.is_empty() {
        let senior = senior.ok_or_else(|| format!("Set a CLI command for a {department} senior or worker"))?;
        selected_workers.push((senior, instruction.clone()));
    }
    let role = format!("{} WORKER", department.to_uppercase());
    let result_instruction = if department.eq_ignore_ascii_case("QA") {
        "Verify the task against the actual project, run appropriate checks, and inspect the diff and test evidence. Reply with one JSON object with result pass or fail, a summary, and issue details when it fails. Example: {\"result\":\"fail\",\"summary\":\"...\",\"issue\":\"...\"}."
    } else {
        "Complete the assigned work in the project directory. Run appropriate checks. Reply with one JSON object such as {\"result\":\"done\",\"summary\":\"what changed and what you tested\"}."
    };
    let mut outputs = Vec::new();
    let mut qa_failed = false;
    for (worker, assignment) in selected_workers {
        let prompt = format!(
            "ROLE: {}\nTASK ID: {}\nDEPARTMENT: {}\nASSIGNMENT: {}\n{}\n\n{}{}",
            role, task.id, department,
            if assignment.is_empty() { &instruction } else { &assignment },
            result_instruction, base_context(state, task)?, evidence,
        );
        let output = run_agent(app, state, task, &worker, workspace, &prompt).await?;
        if department.eq_ignore_ascii_case("QA") {
            match json_response(&output).and_then(|value| value.get("result").and_then(Value::as_str).map(str::to_owned)).as_deref() {
                Some("pass") => {},
                Some("fail") => qa_failed = true,
                _ => return Err(format!("{} must return QA JSON with result pass or fail", worker.name)),
            }
        }
        add_message(app, state, &task.id, Some(&worker), Some(department), &response_summary(&output), "result")?;
        outputs.push(format!("{}:\n{}", worker.name, output));
    }
    if department.eq_ignore_ascii_case("QA") {
        Ok(json!({"result": if qa_failed { "fail" } else { "pass" }, "summary": outputs.join("\n\n")}).to_string())
    } else {
        Ok(outputs.join("\n\n"))
    }
}

fn direct_assignee(agents: &[Agent], department: &str, id: &str) -> Result<Agent, String> {
    agents.iter().find(|agent| agent.id == id && agent.department.eq_ignore_ascii_case(department) && agent.harness_id.is_some())
        .cloned().ok_or_else(|| "The assigned agent is unavailable in this department".into())
}

fn senior_assignments(response: &Value, workers: &[Agent]) -> Result<Vec<(Agent, String)>, String> {
    let entries = if let Some(assignments) = response.get("assignments") {
        assignments.as_array().ok_or("Senior assignments must be a list")?.iter().collect::<Vec<_>>()
    } else if response.get("agentId").is_some() {
        vec![response]
    } else {
        Vec::new()
    };
    let mut selected = Vec::new();
    for entry in entries {
        let id = entry.get("agentId").and_then(Value::as_str).ok_or("Senior assignment needs an agentId")?;
        let worker = workers.iter().find(|worker| worker.id == id)
            .ok_or("Senior selected an agent outside this department or without a configured CLI")?;
        if selected.iter().any(|(agent, _): &(Agent, String)| agent.id == id) {
            return Err("Senior assigned the same worker twice".into());
        }
        selected.push((worker.clone(), entry.get("instruction").and_then(Value::as_str).unwrap_or("").to_string()));
    }
    Ok(selected)
}

async fn run_agent(
    app: &AppHandle,
    state: &Arc<OfficeState>,
    task: &Task,
    agent: &Agent,
    workspace: &Path,
    prompt: &str,
) -> Result<String, String> {
    if task_stopped(state, &task.id)? { return Err("Run canceled".into()); }
    let harness_id = agent.harness_id.as_ref().ok_or("Agent needs a harness")?;
    let harness = state
        .store
        .get::<Harness>("harness", harness_id)?
        .ok_or("Agent harness was removed")?;
    let mut run = Run {
        id: new_id(),
        task_id: task.id.clone(),
        agent_id: agent.id.clone(),
        harness_id: harness.id.clone(),
        status: "queued".into(),
        exit_code: None,
        started_at: now(),
        ended_at: None,
    };
    state.store.put("run", &run.id, &run)?;
    changed(app);
    let result = async {
        let _slot = acquire_slot(state, &task.id).await?;
        if task_stopped(state, &task.id)? { return Err("Run canceled".into()); }
        run.status = "running".into();
        state.store.put("run", &run.id, &run)?;
        changed(app);
        let output = execute_harness(app, state, &run, &harness, workspace, prompt).await?;
        if task_stopped(state, &task.id)? { return Err("Run canceled".into()); }
        Ok(output)
    }.await;
    run.ended_at = Some(now());
    match result {
        Ok((exit_code, output)) => {
            run.exit_code = Some(exit_code);
            run.status = if exit_code == 0 { "done" } else { "failed" }.into();
            state.store.put("run", &run.id, &run)?;
            changed(app);
            if exit_code == 0 {
                Ok(output)
            } else {
                Err(format!(
                    "{} exited with code {}. Review its terminal output",
                    agent.name, exit_code
                ))
            }
        }
        Err(error) => {
            run.status = if error == "Run canceled" {
                "canceled"
            } else {
                "failed"
            }
            .into();
            state.store.put("run", &run.id, &run)?;
            changed(app);
            Err(error)
        }
    }
}

async fn execute_harness(
    app: &AppHandle,
    state: &Arc<OfficeState>,
    run: &Run,
    harness: &Harness,
    workspace: &Path,
    prompt: &str,
) -> Result<(i32, String), String> {
    let (install_dir, shared_path) = crate::terminal::shared_cli_environment(&state.data_dir)?;
    #[cfg(target_os = "windows")]
    let executable = {
        let requested = Path::new(&harness.command);
        let mut found = requested.to_path_buf();
        if !requested.is_file() && requested.parent().is_none_or(|parent| parent.as_os_str().is_empty()) {
            let extensions: &[&str] = if requested.extension().is_some() { &[""] } else { &["exe", "ps1", "cmd", "bat"] };
            'search: for directory in std::env::split_paths(&shared_path) {
                for extension in extensions {
                    let candidate = if extension.is_empty() { directory.join(requested) } else { directory.join(format!("{}.{}", harness.command, extension)) };
                    if candidate.is_file() { found = candidate; break 'search; }
                }
            }
        }
        let is_batch_script = found
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| {
                extension.eq_ignore_ascii_case("cmd") || extension.eq_ignore_ascii_case("bat")
            });
        if is_batch_script {
            return Err("Automatic tasks need a native executable or a PowerShell CLI launcher. Windows batch launchers can reinterpret task text as shell commands".into());
        }
        found
    };
    let prompt_dir = state.data_dir.join("prompts");
    std::fs::create_dir_all(&prompt_dir).map_err(|error| error.to_string())?;
    let prompt_file = prompt_dir.join(format!("{}.md", run.id));
    std::fs::write(&prompt_file, prompt).map_err(|error| error.to_string())?;
    let prompt_path = prompt_file.to_string_lossy();
    let (arg_templates, mode) = harness.execution_invocation();
    let has_prompt_arg = arg_templates
        .iter()
        .any(|arg| arg.contains("{prompt}") || arg.contains("{prompt_file}"));
    let mut args = arg_templates
        .iter()
        .map(|arg| {
            arg.replace("{prompt_file}", &prompt_path)
                .replace("{prompt}", prompt)
        })
        .collect::<Vec<_>>();
    if mode == "arg" && !has_prompt_arg {
        args.push(prompt.into());
    }
    #[cfg(target_os = "windows")]
    let mut command = if executable.extension().is_some_and(|extension| extension.eq_ignore_ascii_case("ps1")) {
        let mut process = Command::new("powershell.exe");
        process.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File"]);
        process.arg(&executable);
        process
    } else { Command::new(&executable) };
    #[cfg(not(target_os = "windows"))]
    let mut command = Command::new(&harness.command);
    command
        .args(&args)
        .env("PATH", shared_path)
        .env("NPM_CONFIG_PREFIX", install_dir)
        .current_dir(workspace)
        .stdin(if mode == "stdin" {
            std::process::Stdio::piped()
        } else {
            std::process::Stdio::null()
        })
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            let _ = std::fs::remove_file(&prompt_file);
            return Err(format!("Could not start {}: {}", harness.name, error));
        }
    };
    if mode == "stdin" {
        if let Some(mut input) = child.stdin.take() {
            input
                .write_all(prompt.as_bytes())
                .await
                .map_err(|error| error.to_string())?;
            input.shutdown().await.map_err(|error| error.to_string())?;
        }
    }

    let output = Arc::new(tokio::sync::Mutex::new(String::new()));
    let stdout = child.stdout.take().ok_or("CLI stdout unavailable")?;
    let stderr = child.stderr.take().ok_or("CLI stderr unavailable")?;
    let stdout_task = tauri::async_runtime::spawn(pump_output(
        stdout,
        app.clone(),
        state.clone(),
        run.clone(),
        output.clone(),
    ));
    let stderr_task = tauri::async_runtime::spawn(pump_output(
        stderr,
        app.clone(),
        state.clone(),
        run.clone(),
        output.clone(),
    ));
    let (sender, receiver) = tokio::sync::oneshot::channel();
    state
        .active
        .lock()
        .map_err(|error| error.to_string())?
        .insert(run.id.clone(), sender);
    if task_stopped(state, &run.task_id)? {
        if let Some(sender) = state.active.lock().map_err(|error| error.to_string())?.remove(&run.id) {
            let _ = sender.send(());
        }
    }
    let status = tokio::select! {
        status = child.wait() => status.map_err(|error| error.to_string()),
        _ = receiver => {
            #[cfg(target_os = "windows")]
            if let Some(pid) = child.id() {
                let _ = Command::new("taskkill")
                    .args(["/PID", &pid.to_string(), "/T", "/F"])
                    .output().await;
            }
            let _ = child.kill().await;
            Err("Run canceled".into())
        }
    };
    state
        .active
        .lock()
        .map_err(|error| error.to_string())?
        .remove(&run.id);
    if status.as_ref().err().is_some_and(|error| error == "Run canceled") {
        stdout_task.abort();
        stderr_task.abort();
    } else {
        stdout_task.await.map_err(|error| error.to_string())??;
        stderr_task.await.map_err(|error| error.to_string())??;
    }
    let _ = std::fs::remove_file(prompt_file);
    let text = output.lock().await.clone();
    status.map(|exit| (exit.code().unwrap_or(-1), text))
}

async fn pump_output<R: AsyncRead + Unpin>(
    mut stream: R,
    app: AppHandle,
    state: Arc<OfficeState>,
    run: Run,
    output: Arc<tokio::sync::Mutex<String>>,
) -> Result<(), String> {
    let mut buffer = [0_u8; 4096];
    loop {
        let count = stream
            .read(&mut buffer)
            .await
            .map_err(|error| error.to_string())?;
        if count == 0 {
            return Ok(());
        }
        let chunk = String::from_utf8_lossy(&buffer[..count]).to_string();
        state.store.append_output(&run.id, &chunk)?;
        {
            let mut text = output.lock().await;
            text.push_str(&chunk);
            if text.len() > 1_000_000 {
                let mut cut = text.len() - 1_000_000;
                while !text.is_char_boundary(cut) {
                    cut += 1;
                }
                text.drain(..cut);
            }
        }
        let _ = app.emit(
            "run-output",
            json!({
                "runId": run.id,
                "agentId": run.agent_id,
                "taskId": run.task_id,
                "chunk": chunk,
            }),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::{delegation_target, direct_assignee, json_response, manager_assignments, senior_assignments};
    use crate::model::{Agent, Department, Task};
    use serde_json::json;

    #[test]
    fn senior_can_assign_multiple_workers_but_only_from_the_department() {
        let workers = ["first", "second"].map(|id| Agent {
            id: id.into(), name: id.into(), department: "Dev".into(), role: "worker".into(),
            harness_id: Some("cli".into()), manager_id: None,
        });
        let response = json!({"assignments": [
            {"agentId": "first", "instruction": "Build"},
            {"agentId": "second", "instruction": "Review"}
        ]});
        let selected = senior_assignments(&response, &workers).unwrap();
        assert_eq!(selected.iter().map(|(agent, instruction)| (agent.id.as_str(), instruction.as_str())).collect::<Vec<_>>(),
                   vec![("first", "Build"), ("second", "Review")]);
        assert!(senior_assignments(&json!({"agentId": "outside"}), &workers).is_err());
        assert!(senior_assignments(&json!({"assignments": [{"agentId": "first"}, {"agentId": "first"}]}), &workers).is_err());
        assert_eq!(senior_assignments(&json!({"agentId": "first"}), &workers).unwrap().len(), 1);
    }

    #[test]
    fn existing_tasks_without_a_department_owner_still_load() {
        let task: Task = serde_json::from_value(json!({
            "id": "old", "title": "Old task", "prompt": "Check", "status": "done",
            "department": "QA", "round": 0, "createdAt": "today", "updatedAt": "today"
        })).unwrap();
        assert!(task.owner_department_id.is_none());
    }

    #[test]
    fn reads_multiline_department_assignments_from_cli_output() {
        let output = "Here is the plan:\n```json\n{\n  \"assignments\": [\n    {\"agentId\": \"first\", \"instruction\": \"Build\"},\n    {\"agentId\": \"second\", \"instruction\": \"Review\"}\n  ]\n}\n```";
        let response = json_response(output).unwrap();
        assert_eq!(response["assignments"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn cli_echoed_json_examples_do_not_override_the_final_answer() {
        let output = "user\nReply with {\"assignments\":[{\"agentId\":\"worker id\"}]}\ncodex\n{\"instruction\":\"Count to 5\",\"meta\":{\"choice\":\"self\"}}\ntokens used: 200";
        let response = json_response(output).unwrap();
        assert_eq!(response["instruction"], "Count to 5");
        assert!(senior_assignments(&response, &[]).unwrap().is_empty());
        let departments = ["Manager", "Dev", "QA"].map(|name| Department { id: name.into(), name: name.into() });
        let agents = ["Dev", "QA"].map(|name| Agent { id: name.into(), name: format!("Senior {name}"),
            department: name.into(), role: "senior".into(), harness_id: Some("cli".into()), manager_id: None });
        let routed = manager_assignments("user\nExample: {\"assignments\":[{\"department\":\"QA\",\"instruction\":\"example\"}]}\ncodex\n{\"assignments\":[{\"department\":\"QA\",\"instruction\":\"check\"},{\"department\":\"Dev\",\"instruction\":\"build\"}]}", &departments, &agents).unwrap();
        assert_eq!(routed, [("Dev".into(), "build".into()), ("QA".into(), "check".into())]);
        assert!(manager_assignments("{\"assignments\":[{\"department\":\"Manager\",\"instruction\":\"work\"}]}", &departments, &agents).is_err());
    }

    #[test]
    fn direct_tasks_use_only_the_selected_agent() {
        let agents = ["first", "second"].map(|id| Agent {
            id: id.into(), name: id.into(), department: "Dev".into(), role: "worker".into(),
            harness_id: Some("cli".into()), manager_id: None,
        });
        assert_eq!(direct_assignee(&agents, "Dev", "second").unwrap().id, "second");
        assert!(direct_assignee(&agents, "QA", "second").is_err());
        assert!(direct_assignee(&agents, "Dev", "missing").is_err());
    }

    #[test]
    fn delegation_routes_a_department_to_its_senior_and_an_agent_by_name() {
        let departments = ["Planning", "Dev"].map(|name| Department { id: name.into(), name: name.into() });
        let agents = [
            Agent { id: "planning".into(), name: "Senior Planning".into(), department: "Planning".into(), role: "senior".into(), harness_id: Some("codex".into()), manager_id: None },
            Agent { id: "dev".into(), name: "Senior Dev".into(), department: "Dev".into(), role: "senior".into(), harness_id: Some("opencode".into()), manager_id: None },
            Agent { id: "worker".into(), name: "Junior Dev".into(), department: "Dev".into(), role: "worker".into(), harness_id: Some("codex".into()), manager_id: Some("dev".into()) },
        ];
        assert_eq!(delegation_target(&agents, &departments, "planning", "Dev").unwrap().0.id, "dev");
        assert!(!delegation_target(&agents, &departments, "planning", "Dev").unwrap().2);
        assert_eq!(delegation_target(&agents, &departments, "planning", "Junior Dev").unwrap().0.id, "worker");
        assert!(delegation_target(&agents, &departments, "planning", "Junior Dev").unwrap().2);
        assert!(delegation_target(&agents, &departments, "planning", "Planning").is_err());
        assert!(delegation_target(&agents, &departments, "planning", "QA").is_err());
    }
}
