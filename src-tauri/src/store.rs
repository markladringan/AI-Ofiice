use crate::model::*;
use rusqlite::{params, Connection, OptionalExtension};
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Mutex;

pub struct Store {
    connection: Mutex<Connection>,
}

impl Store {
    pub fn open(path: &Path) -> Result<Self, String> {
        let connection = Connection::open(path).map_err(|error| error.to_string())?;
        connection
            .execute_batch(
                "PRAGMA journal_mode=WAL;
                 CREATE TABLE IF NOT EXISTS items (
                   kind TEXT NOT NULL,
                   id TEXT NOT NULL,
                   data TEXT NOT NULL,
                   PRIMARY KEY (kind, id)
                 );
                 CREATE TABLE IF NOT EXISTS settings (
                   key TEXT PRIMARY KEY,
                   value TEXT NOT NULL
                 );
                 CREATE TABLE IF NOT EXISTS run_output (
                   id INTEGER PRIMARY KEY AUTOINCREMENT,
                   run_id TEXT NOT NULL,
                   chunk TEXT NOT NULL
                 );
                 CREATE INDEX IF NOT EXISTS run_output_run_id ON run_output(run_id, id);",
            )
            .map_err(|error| error.to_string())?;
        let store = Self {
            connection: Mutex::new(connection),
        };
        store.seed()?;
        store.recover_interrupted_runs()?;
        Ok(store)
    }

    fn recover_interrupted_runs(&self) -> Result<(), String> {
        for mut run in self.list::<Run>("run")? {
            if ["running", "queued", "starting"].contains(&run.status.as_str()) {
                run.status = "interrupted".into();
                run.ended_at = Some(crate::now());
                self.put("run", &run.id, &run)?;
            }
        }
        for mut task in self.list::<Task>("task")? {
            if ["running", "queued", "starting"].contains(&task.status.as_str()) {
                task.status = "interrupted".into();
                task.updated_at = crate::now();
                self.put("task", &task.id, &task)?;
            }
        }
        Ok(())
    }

    fn seed(&self) -> Result<(), String> {
        if self.get_setting("initial_departments_seeded_v1")?.is_none() && self.list::<Department>("department")?.is_empty() {
            for (id, name) in [("department-1", "Department 1"), ("planning", "Planning")] {
                self.put(
                    "department",
                    id,
                    &Department {
                        id: id.into(),
                        name: name.into(),
                    },
                )?;
                self.put(
                    "agent",
                    &format!("senior-{id}"),
                    &Agent {
                        id: format!("senior-{id}"),
                        name: format!("Senior {name}"),
                        department: name.into(),
                        role: "senior".into(),
                        harness_id: None,
                        manager_id: None,
                    },
                )?;
            }
        }
        if self.get_setting("initial_departments_seeded_v1")?.is_none() {
            self.set_setting("initial_departments_seeded_v1", &true)?;
        }
        if self.get_setting("layout")?.is_none() {
            self.set_setting("layout", &json!({"rooms": [
                {"id":"department-1","name":"Department 1","kind":"department","x":0,"z":0,"width":8,"depth":8,"desks":2},
                {"id":"pantry","name":"Pantry","kind":"pantry","x":0,"z":9,"width":8,"depth":8},
                {"id":"lounge","name":"Lounge","kind":"lounge","x":14,"z":9,"width":8,"depth":8},
                {"id":"planning","name":"Planning","kind":"department","x":22,"z":0,"width":8,"depth":8,"desks":1}
            ]}))?;
        }
        if self.get_setting("manager_setup_v1")?.is_none() {
            let departments = self.list::<Department>("department")?;
            let manager = if let Some(existing) = departments.iter().find(|item| item.name.eq_ignore_ascii_case("Manager")) {
                existing.clone()
            } else {
                let id = if departments.iter().any(|item| item.id == "manager") { crate::new_id() } else { "manager".into() };
                let department = Department { id, name: "Manager".into() };
                self.put("department", &department.id, &department)?;
                department
            };
            let agents = self.list::<Agent>("agent")?;
            if !agents.iter().any(|agent| agent.department.eq_ignore_ascii_case("Manager") && agent.role == "senior") {
                let id = if agents.iter().any(|agent| agent.id == "office-manager") { crate::new_id() } else { "office-manager".into() };
                self.put("agent", &id, &Agent {
                    id: id.clone(), name: "Manager".into(), department: manager.name,
                    role: "senior".into(), harness_id: None, manager_id: None,
                })?;
            }
            let mut layout = self.get_setting("layout")?.unwrap_or_else(|| json!({"rooms": []}));
            let rooms = layout.get_mut("rooms").and_then(Value::as_array_mut).ok_or("Office layout needs a rooms array")?;
            if !rooms.iter().any(|room| room.get("kind").and_then(Value::as_str) == Some("department") &&
                room.get("name").and_then(Value::as_str).is_some_and(|name| name.eq_ignore_ascii_case("Manager"))) {
                let mut positions = rooms.iter().enumerate().map(|(index, room)| (
                    room.get("gridX").and_then(Value::as_i64).unwrap_or((index % 3) as i64),
                    room.get("gridY").and_then(Value::as_i64).unwrap_or((index / 3) as i64),
                )).collect::<Vec<_>>();
                let top = positions.iter().map(|(_, y)| *y).min().unwrap_or(1);
                positions.retain(|(_, y)| *y == top);
                positions.sort_by_key(|(x, _)| *x);
                let x = positions.get(positions.len() / 2).map(|(x, _)| *x).unwrap_or(0);
                rooms.push(json!({"id":"manager-office","name":"Manager","kind":"department",
                    "x":0,"z":0,"width":8,"depth":8,"desks":1,"gridX":x,"gridY":top-1}));
                self.set_setting("layout", &layout)?;
            }
            self.set_setting("manager_setup_v1", &true)?;
        }
        let layout = self.get_setting("layout")?.unwrap_or_else(|| json!({"rooms": []}));
        let rooms = layout.get("rooms").and_then(Value::as_array).ok_or("Office layout needs a rooms array")?;
        let agents = self.list::<Agent>("agent")?;
        let tasks = self.list::<Task>("task")?;
        for department in self.list::<Department>("department")? {
            let has_room = rooms.iter().any(|room| room.get("kind").and_then(Value::as_str) == Some("department") &&
                room.get("name").and_then(Value::as_str).is_some_and(|name| name.eq_ignore_ascii_case(&department.name)));
            let has_agent = agents.iter().any(|agent| agent.department.eq_ignore_ascii_case(&department.name));
            let has_pending_task = tasks.iter().any(|task| task.owner_department_id.as_deref() == Some(department.id.as_str()) &&
                ["new", "queued", "running"].contains(&task.status.as_str()));
            if !has_room && !has_agent && !has_pending_task { self.delete("department", &department.id)?; }
        }
        Ok(())
    }

    pub fn delete_department_and_agents(&self, department: &Department) -> Result<(), String> {
        let mut connection = self.connection.lock().map_err(|error| error.to_string())?;
        let transaction = connection.transaction().map_err(|error| error.to_string())?;
        let layout_data: String = transaction.query_row(
            "SELECT value FROM settings WHERE key = 'layout'", [], |row| row.get(0),
        ).map_err(|error| error.to_string())?;
        let mut layout: Value = serde_json::from_str(&layout_data).map_err(|error| error.to_string())?;
        let rooms = layout.get_mut("rooms").and_then(Value::as_array_mut).ok_or("Office layout needs a rooms array")?;
        rooms.retain(|room| !(room.get("kind").and_then(Value::as_str) == Some("department") &&
            room.get("name").and_then(Value::as_str).is_some_and(|name| name.eq_ignore_ascii_case(&department.name))));
        transaction.execute("UPDATE items SET data = json_set(data, '$.managerId', NULL)
            WHERE kind = 'agent' AND json_extract(data, '$.managerId') IN
            (SELECT id FROM items WHERE kind = 'agent' AND lower(json_extract(data, '$.department')) = lower(?1))",
            params![department.name]).map_err(|error| error.to_string())?;
        transaction.execute("UPDATE items SET data = json_set(data, '$.assignedAgentId', NULL)
            WHERE kind = 'task' AND json_extract(data, '$.assignedAgentId') IN
            (SELECT id FROM items WHERE kind = 'agent' AND lower(json_extract(data, '$.department')) = lower(?1))",
            params![department.name]).map_err(|error| error.to_string())?;
        transaction.execute("UPDATE items SET data = json_set(data, '$.ownerDepartmentId', NULL)
            WHERE kind = 'task' AND json_extract(data, '$.ownerDepartmentId') = ?1",
            params![department.id]).map_err(|error| error.to_string())?;
        transaction.execute("DELETE FROM items WHERE kind = 'agent' AND lower(json_extract(data, '$.department')) = lower(?1)",
            params![department.name]).map_err(|error| error.to_string())?;
        let removed = transaction.execute("DELETE FROM items WHERE kind = 'department' AND id = ?1",
            params![department.id]).map_err(|error| error.to_string())?;
        if removed == 0 { return Err("Department was not found".into()); }
        transaction.execute("UPDATE settings SET value = ?1 WHERE key = 'layout'",
            params![serde_json::to_string(&layout).map_err(|error| error.to_string())?])
            .map_err(|error| error.to_string())?;
        transaction.commit().map_err(|error| error.to_string())
    }

    pub fn put<T: Serialize>(&self, kind: &str, id: &str, value: &T) -> Result<(), String> {
        let data = serde_json::to_string(value).map_err(|error| error.to_string())?;
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        connection
            .execute(
                "INSERT INTO items(kind, id, data) VALUES (?1, ?2, ?3)
             ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data",
                params![kind, id, data],
            )
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub fn put_agent_with_layout(
        &self,
        agent: &Agent,
        layout: Option<&Value>,
    ) -> Result<(), String> {
        let agent_data = serde_json::to_string(agent).map_err(|error| error.to_string())?;
        let layout_data = layout
            .map(serde_json::to_string)
            .transpose()
            .map_err(|error| error.to_string())?;
        let mut connection = self.connection.lock().map_err(|error| error.to_string())?;
        let transaction = connection
            .transaction()
            .map_err(|error| error.to_string())?;
        transaction
            .execute(
                "INSERT INTO items(kind, id, data) VALUES ('agent', ?1, ?2)
             ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data",
                params![agent.id, agent_data],
            )
            .map_err(|error| error.to_string())?;
        if let Some(layout_data) = layout_data {
            transaction
                .execute(
                    "INSERT INTO settings(key, value) VALUES ('layout', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![layout_data],
                )
                .map_err(|error| error.to_string())?;
        }
        transaction.commit().map_err(|error| error.to_string())
    }

    pub fn get<T: DeserializeOwned>(&self, kind: &str, id: &str) -> Result<Option<T>, String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        let data: Option<String> = connection
            .query_row(
                "SELECT data FROM items WHERE kind = ?1 AND id = ?2",
                params![kind, id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        data.map(|value| serde_json::from_str(&value).map_err(|error| error.to_string()))
            .transpose()
    }

    pub fn list<T: DeserializeOwned>(&self, kind: &str) -> Result<Vec<T>, String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        let mut statement = connection
            .prepare("SELECT data FROM items WHERE kind = ?1 ORDER BY rowid")
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map(params![kind], |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?;
        rows.map(|row| {
            let data = row.map_err(|error| error.to_string())?;
            serde_json::from_str(&data).map_err(|error| error.to_string())
        })
        .collect()
    }

    pub fn delete(&self, kind: &str, id: &str) -> Result<(), String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        connection
            .execute(
                "DELETE FROM items WHERE kind = ?1 AND id = ?2",
                params![kind, id],
            )
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub fn delete_agent_and_unlink(&self, id: &str) -> Result<(), String> {
        let mut connection = self.connection.lock().map_err(|error| error.to_string())?;
        let transaction = connection.transaction().map_err(|error| error.to_string())?;
        let removed = transaction.execute(
            "DELETE FROM items WHERE kind = 'agent' AND id = ?1", params![id],
        ).map_err(|error| error.to_string())?;
        if removed == 0 { return Err("Agent was not found".into()); }
        transaction.execute(
            "UPDATE items SET data = json_set(data, '$.managerId', NULL)
             WHERE kind = 'agent' AND json_extract(data, '$.managerId') = ?1",
            params![id],
        ).map_err(|error| error.to_string())?;
        transaction.execute(
            "UPDATE items SET data = json_set(data, '$.assignedAgentId', NULL)
             WHERE kind = 'task' AND json_extract(data, '$.assignedAgentId') = ?1",
            params![id],
        ).map_err(|error| error.to_string())?;
        transaction.commit().map_err(|error| error.to_string())
    }

    pub fn delete_task_with_history(&self, id: &str) -> Result<(), String> {
        let mut connection = self.connection.lock().map_err(|error| error.to_string())?;
        let transaction = connection.transaction().map_err(|error| error.to_string())?;
        let removed = transaction.execute(
            "DELETE FROM items WHERE kind = 'task' AND id = ?1", params![id],
        ).map_err(|error| error.to_string())?;
        if removed == 0 { return Err("Task was not found".into()); }
        transaction.execute(
            "DELETE FROM run_output WHERE run_id IN
             (SELECT id FROM items WHERE kind = 'run' AND json_extract(data, '$.taskId') = ?1)",
            params![id],
        ).map_err(|error| error.to_string())?;
        for kind in ["run", "message"] {
            transaction.execute(
                "DELETE FROM items WHERE kind = ?1 AND json_extract(data, '$.taskId') = ?2",
                params![kind, id],
            ).map_err(|error| error.to_string())?;
        }
        transaction.commit().map_err(|error| error.to_string())
    }

    pub fn put_message_if_task_exists(&self, message: &TaskMessage) -> Result<bool, String> {
        let data = serde_json::to_string(message).map_err(|error| error.to_string())?;
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        let inserted = connection.execute(
            "INSERT INTO items(kind, id, data)
             SELECT 'message', ?1, ?2 WHERE EXISTS
             (SELECT 1 FROM items WHERE kind = 'task' AND id = ?3)",
            params![message.id, data, message.task_id],
        ).map_err(|error| error.to_string())?;
        Ok(inserted > 0)
    }

    pub fn set_setting<T: Serialize>(&self, key: &str, value: &T) -> Result<(), String> {
        let data = serde_json::to_string(value).map_err(|error| error.to_string())?;
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        connection
            .execute(
                "INSERT INTO settings(key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, data],
            )
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub fn get_setting(&self, key: &str) -> Result<Option<Value>, String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        let data: Option<String> = connection
            .query_row(
                "SELECT value FROM settings WHERE key = ?1",
                params![key],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        data.map(|value| serde_json::from_str(&value).map_err(|error| error.to_string()))
            .transpose()
    }

    pub fn append_output(&self, run_id: &str, chunk: &str) -> Result<(), String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        connection
            .execute(
                "INSERT INTO run_output(run_id, chunk) VALUES (?1, ?2)",
                params![run_id, chunk],
            )
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub fn output(&self, run_id: &str) -> Result<String, String> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        let mut statement = connection
            .prepare("SELECT chunk FROM run_output WHERE run_id = ?1 ORDER BY id")
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map(params![run_id], |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?;
        rows.map(|row| row.map_err(|error| error.to_string()))
            .collect()
    }

    pub fn snapshot(&self) -> Result<OfficeSnapshot, String> {
        Ok(OfficeSnapshot {
            project_path: self
                .get_setting("project_path")?
                .and_then(|value| value.as_str().map(str::to_owned)),
            harnesses: self.list("harness")?,
            agents: self.list("agent")?,
            departments: self.list("department")?,
            brain_docs: self.list("brain_doc")?,
            tasks: self.list("task")?,
            messages: self.list("message")?,
            runs: self.list("run")?,
            layout: self.get_setting("layout")?.unwrap_or(json!({"rooms":[]})),
            max_concurrent_runs: self
                .get_setting("max_concurrent_runs")?
                .and_then(|value| value.as_u64())
                .unwrap_or(2) as usize,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::Store;
    use crate::model::{Agent, Department, Run, Task, TaskMessage};
    use std::path::Path;

    #[test]
    fn seeds_one_private_manager_room_and_agent_without_overwriting_layout() {
        let store = Store::open(Path::new(":memory:")).unwrap();
        let manager = store.list::<Agent>("agent").unwrap().into_iter()
            .find(|agent| agent.department == "Manager").unwrap();
        assert_eq!(manager.name, "Manager");
        assert!(manager.harness_id.is_none());
        assert_eq!(store.list::<Department>("department").unwrap().iter().filter(|item| item.name == "Manager").count(), 1);
        let layout = store.get_setting("layout").unwrap().unwrap();
        let rooms = layout["rooms"].as_array().unwrap();
        assert_eq!(rooms.iter().filter(|room| room["id"] == "manager-office").count(), 1);
        assert_eq!(rooms.len(), 5);
        assert!(rooms.iter().any(|room| room["name"] == "Department 1"));
        assert!(rooms.iter().any(|room| room["name"] == "Pantry"));
        assert!(rooms.iter().any(|room| room["name"] == "Lounge"));
        assert!(rooms.iter().any(|room| room["name"] == "Planning"));
        store.seed().unwrap();
        assert_eq!(store.get_setting("layout").unwrap().unwrap(), layout);
        assert_eq!(store.list::<Agent>("agent").unwrap().iter().filter(|item| item.department == "Manager").count(), 1);
    }

    #[test]
    fn deleted_departments_do_not_reappear_and_leave_task_history() {
        let store = Store::open(Path::new(":memory:")).unwrap();
        store.put("task", "department-task", &Task {
            id: "department-task".into(), title: "Old department task".into(), prompt: "Work".into(),
            status: "done".into(), department: Some("Department 1".into()),
            owner_department_id: Some("department-1".into()), assigned_agent_id: Some("senior-department-1".into()),
            round: 0, created_at: crate::now(), updated_at: crate::now(),
        }).unwrap();
        let department = store.get::<Department>("department", "department-1").unwrap().unwrap();
        store.delete_department_and_agents(&department).unwrap();
        assert!(store.get::<Department>("department", "department-1").unwrap().is_none());
        assert!(store.get::<Agent>("agent", "senior-department-1").unwrap().is_none());
        let task = store.get::<Task>("task", "department-task").unwrap().unwrap();
        assert_eq!(task.owner_department_id, None);
        assert_eq!(task.assigned_agent_id, None);
        assert!(store.get_setting("layout").unwrap().unwrap()["rooms"].as_array().unwrap()
            .iter().all(|room| room["name"] != "Department 1"));
        store.put("department", "hr", &Department { id: "hr".into(), name: "HR".into() }).unwrap();
        store.seed().unwrap();
        assert!(store.get::<Department>("department", "department-1").unwrap().is_none());
        assert!(store.get::<Department>("department", "hr").unwrap().is_none());
    }

    #[test]
    fn deleting_task_removes_its_history_only() {
        let store = Store::open(Path::new(":memory:")).unwrap();
        let make_task = |id: &str| Task {
            id: id.into(), title: id.into(), prompt: id.into(), status: "done".into(),
            department: None, owner_department_id: None, assigned_agent_id: None, round: 0, created_at: crate::now(), updated_at: crate::now(),
        };
        for id in ["old", "keep"] {
            store.put("task", id, &make_task(id)).unwrap();
            store.put("message", &format!("message-{id}"), &TaskMessage {
                id: format!("message-{id}"), task_id: id.into(), from_agent_id: None,
                from_name: "You".into(), recipient_department: None, body: "hello".into(),
                kind: "chat".into(), created_at: crate::now(),
            }).unwrap();
            store.put("run", &format!("run-{id}"), &Run {
                id: format!("run-{id}"), task_id: id.into(), agent_id: "senior-dev".into(),
                harness_id: "cli".into(), status: "done".into(), exit_code: Some(0),
                started_at: crate::now(), ended_at: Some(crate::now()),
            }).unwrap();
            store.append_output(&format!("run-{id}"), "output").unwrap();
        }

        store.delete_task_with_history("old").unwrap();
        assert!(store.get::<Task>("task", "old").unwrap().is_none());
        assert!(store.get::<TaskMessage>("message", "message-old").unwrap().is_none());
        assert!(store.get::<Run>("run", "run-old").unwrap().is_none());
        assert!(store.output("run-old").unwrap().is_empty());
        assert!(store.get::<Task>("task", "keep").unwrap().is_some());
        assert_eq!(store.output("run-keep").unwrap(), "output");
        assert!(!store.put_message_if_task_exists(&TaskMessage {
            id: "late".into(), task_id: "old".into(), from_agent_id: None,
            from_name: "You".into(), recipient_department: None, body: "late".into(),
            kind: "terminal".into(), created_at: crate::now(),
        }).unwrap());
    }

    #[test]
    fn deleting_agent_keeps_workers_and_clears_their_manager() {
        let store = Store::open(Path::new(":memory:")).unwrap();
        store.put("task", "assigned", &Task {
            id: "assigned".into(), title: "Assigned".into(), prompt: "Work".into(),
            status: "done".into(), department: Some("Department 1".into()),
            owner_department_id: Some("department-1".into()), assigned_agent_id: Some("senior-department-1".into()),
            round: 0, created_at: crate::now(), updated_at: crate::now(),
        }).unwrap();
        store.put("agent", "worker", &Agent {
            id: "worker".into(), name: "Worker".into(), department: "Department 1".into(),
            role: "worker".into(), harness_id: None, manager_id: Some("senior-department-1".into()),
        }).unwrap();
        store.delete_agent_and_unlink("senior-department-1").unwrap();
        assert!(store.get::<Agent>("agent", "senior-department-1").unwrap().is_none());
        assert_eq!(store.get::<Agent>("agent", "worker").unwrap().unwrap().manager_id, None);
        let task = store.get::<Task>("task", "assigned").unwrap().unwrap();
        assert_eq!(task.assigned_agent_id, None);
        assert_eq!(task.owner_department_id.as_deref(), Some("department-1"));
    }
}
