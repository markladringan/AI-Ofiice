use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Harness {
    pub id: String,
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub mode: String,
}

pub fn default_cli_invocation(command: &str) -> (Vec<String>, &'static str) {
    let name = std::path::Path::new(command).file_stem()
        .and_then(|stem| stem.to_str()).unwrap_or(command).to_ascii_lowercase();
    match name.as_str() {
        "codex" => (vec!["exec".into(), "--skip-git-repo-check".into()], "stdin"),
        "claude" => (vec!["--print".into(), "{prompt}".into()], "arg"),
        "opencode" => (vec!["run".into(), "{prompt}".into()], "arg"),
        "copilot" => (vec!["-p".into(), "{prompt}".into()], "arg"),
        _ => (vec!["{prompt}".into()], "arg"),
    }
}

impl Harness {
    pub fn execution_invocation(&self) -> (Vec<String>, String) {
        if self.mode == "arg" && self.args.len() == 1 && self.args[0] == "{prompt}" {
            let (args, mode) = default_cli_invocation(&self.command);
            return (args, mode.into());
        }
        if self.mode == "stdin" && default_cli_invocation(&self.command).1 == "stdin"
            && self.args.first().is_some_and(|arg| arg == "exec")
            && self.args.last().is_some_and(|arg| arg == "-") {
            if self.args.len() == 2 { return (default_cli_invocation(&self.command).0, self.mode.clone()); }
            let mut args = self.args.clone();
            args.pop();
            return (args, self.mode.clone());
        }
        (self.args.clone(), self.mode.clone())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Agent {
    pub id: String,
    pub name: String,
    pub department: String,
    pub role: String,
    pub harness_id: Option<String>,
    pub manager_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInput {
    pub id: Option<String>,
    pub name: String,
    pub department: String,
    pub role: String,
    pub harness_id: Option<String>,
    pub cli_command: Option<String>,
    pub manager_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Department {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct DepartmentInput {
    pub id: Option<String>,
    pub name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrainDoc {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub content: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct BrainDocInput {
    pub id: Option<String>,
    pub name: String,
    pub kind: String,
    pub content: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: String,
    pub title: String,
    pub prompt: String,
    pub status: String,
    pub department: Option<String>,
    #[serde(default)]
    pub owner_department_id: Option<String>,
    #[serde(default)]
    pub assigned_agent_id: Option<String>,
    pub round: u32,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct CreateTaskInput {
    pub title: String,
    pub prompt: String,
    pub department_id: Option<String>,
    pub agent_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskMessage {
    pub id: String,
    pub task_id: String,
    pub from_agent_id: Option<String>,
    pub from_name: String,
    pub recipient_department: Option<String>,
    pub body: String,
    pub kind: String,
    pub created_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub id: String,
    pub task_id: String,
    pub agent_id: String,
    pub harness_id: String,
    pub status: String,
    pub exit_code: Option<i32>,
    pub started_at: String,
    pub ended_at: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeSnapshot {
    pub project_path: Option<String>,
    pub harnesses: Vec<Harness>,
    pub agents: Vec<Agent>,
    pub departments: Vec<Department>,
    pub brain_docs: Vec<BrainDoc>,
    pub tasks: Vec<Task>,
    pub messages: Vec<TaskMessage>,
    pub runs: Vec<Run>,
    pub layout: Value,
    pub max_concurrent_runs: usize,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_codex_prompt_uses_stdin_without_changing_custom_invocations() {
        let mut harness = Harness {
            id: "codex".into(), name: "Codex".into(), command: "codex".into(),
            args: vec!["{prompt}".into()], mode: "arg".into(),
        };
        assert_eq!(harness.execution_invocation(), (vec!["exec".into(), "--skip-git-repo-check".into()], "stdin".into()));
        harness.args = vec!["exec".into(), "-".into()];
        harness.mode = "stdin".into();
        assert_eq!(harness.execution_invocation(), (vec!["exec".into(), "--skip-git-repo-check".into()], "stdin".into()));
        harness.args = vec!["exec".into(), "--json".into(), "-".into()];
        assert_eq!(harness.execution_invocation(), (vec!["exec".into(), "--json".into()], "stdin".into()));
    }
}
