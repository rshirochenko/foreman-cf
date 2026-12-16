use std::fs;
use std::path::{Path, PathBuf};
use std::task::Poll;

use chrono::{DateTime, Utc};
use foreman_cf::{
    calendar::{Calendar, due},
    compiler::compile,
    runtime::{self, Request, work},
};
use serde_json::json;
use tempfile::TempDir;

const BASE: &str = "examples/daily";
const AUTOMATION: &str = "automations/digest/automation.md";
const TICK: &str = "2026-12-16T00:00:00Z";

fn date(timestamp: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(timestamp).unwrap().to_utc()
}

fn fixture() -> (TempDir, PathBuf) {
    fn copy(src: &Path, dst: &Path) {
        if src.is_dir() {
            fs::create_dir_all(dst).unwrap();
            for child in fs::read_dir(src).unwrap() {
                let child = child.unwrap();
                copy(&child.path(), &dst.join(child.file_name()));
            }
        } else {
            fs::copy(src, dst).unwrap();
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("daily");
    copy(Path::new(BASE), &path);
    (dir, path)
}

fn edit(root: &Path, file: &str, from: &str, to: &str) {
    let file = root.join(file);
    let text = fs::read_to_string(&file).unwrap();
    assert!(text.contains(from));
    fs::write(file, text.replacen(from, to, 1)).unwrap();
}

#[test]
fn cron_numeric_alias_utc_day_or_and_ranges() {
    let at = |expr| Calendar::parse(expr).unwrap().matches(date(TICK));
    assert!(at("*/5 0-23/2 1 6,12 3"));
    assert!(at("0 0 * * 1-5"));
    assert!(at("@daily"));
    assert!(!at("@weekly"));
    assert!(
        Calendar::parse("0 0 * * 7")
            .unwrap()
            .matches(date("2026-12-20T00:00:00Z"))
    );
    assert!(!at("0 1 * * *"));
    for bad in [
        "60 * * * *",
        "* * * *",
        "*/0 * * * *",
        "0 0 * * 6-1",
        "@every 15m",
    ] {
        assert!(Calendar::parse(bad).is_err(), "{bad}");
    }
}

#[test]
fn stable_instance_ids_and_minute_rounding_match_the_js_release() {
    let jobs = compile(Path::new("examples")).unwrap();
    let tick = date(TICK).timestamp_millis();
    let instances = due(&jobs, tick + 59_999).unwrap();
    assert_eq!(instances.len(), 1);
    assert_eq!(instances[0].id, "7184d31982a296220ed0bf9b-29956320");
    assert_eq!(instances[0].params.scheduled_at, "2026-12-16T00:00:00.000Z");
    assert_eq!(instances[0].params.run.stages[1].worker, "editor");
    assert!(due(&jobs, tick - 60_000).unwrap().is_empty());
}

#[test]
fn workers_inherit_model_automation_can_override_and_disable() {
    let (dir, root) = fixture();
    edit(&root, AUTOMATION, "stage: draft", "model: null");
    edit(
        &root,
        "workers/foreman/worker.md",
        "workerRole:",
        "model: worker-model\nworkerRole:",
    );
    let out = compile(dir.path()).unwrap();
    assert_eq!(out[0].run.stages[0].worker, "foreman");
    assert_eq!(out[0].run.stages[0].model, "worker-model");
    edit(&root, AUTOMATION, "model: null", "model: override");
    assert_eq!(
        compile(dir.path()).unwrap()[0].run.stages[0].model,
        "override"
    );
    edit(&root, AUTOMATION, "model: override", "enabled: false");
    assert!(compile(dir.path()).unwrap().is_empty());
}

#[test]
fn rejects_invalid_and_unsupported_capabilities() {
    let tests = [
        ("unknown schema", "factory.yaml", "0.2.0", "0.1"),
        (
            "duplicate keys",
            "factory.yaml",
            "name:",
            "name: first\nname:",
        ),
        (
            "missing worker",
            "factory.yaml",
            "worker: editor",
            "worker: absent",
        ),
        ("unknown stage", AUTOMATION, "stage: draft", "stage: no"),
        ("transition cycle", "factory.yaml", "to: end", "to: draft"),
        ("broken transition", "factory.yaml", "to: end", "to: typo"),
        ("escape", "factory.yaml", "stages/review.md", "../secret.md"),
        (
            "gate",
            "factory.yaml",
            "to: end",
            "gates: {check: {outputs: ok}}\n      to: end",
        ),
        (
            "stage override",
            AUTOMATION,
            "stage: draft",
            "stage: draft\nmodel: override",
        ),
        (
            "multiple foremen",
            "workers/editor/worker.md",
            "review",
            "foreman",
        ),
        (
            "hooks",
            "factory.yaml",
            "repositories: []",
            "repositories: []\nhooks: []",
        ),
        (
            "filters",
            AUTOMATION,
            "event: cron_fired",
            "event: cron_fired\n    filter: {}",
        ),
    ];
    for (label, file, from, to) in tests {
        let (dir, root) = fixture();
        edit(&root, file, from, to);
        assert!(compile(dir.path()).is_err(), "must reject {label}");
    }
    let (dir, root) = fixture();
    edit(&root, "factory.yaml", "name: Daily", "name: &label Daily");
    edit(
        &root,
        "factory.yaml",
        "repositories: []",
        "description: *label\nrepositories: []",
    );
    assert!(format!("{:#}", compile(dir.path()).unwrap_err()).contains("aliases"));
    let (dir, root) = fixture();
    edit(&root, AUTOMATION, "Prepare", &"Z".repeat(25_000));
    assert!(compile(dir.path()).is_err());
}

#[cfg(unix)]
#[test]
fn refuses_symlinked_prompt() {
    let (dir, root) = fixture();
    fs::remove_file(root.join("stages/review.md")).unwrap();
    std::os::unix::fs::symlink(root.join("factory.yaml"), root.join("stages/review.md")).unwrap();
    assert!(compile(dir.path()).is_err());
}

#[test]
fn workflow_request_order_handoff_key_and_output() {
    let jobs = compile(Path::new("examples")).unwrap();
    let instance = due(&jobs, date(TICK).timestamp_millis())
        .unwrap()
        .pop()
        .unwrap();
    let mut requests = Vec::<(String, Request)>::new();
    let run = {
        let future = work(instance.params, &instance.id, |label, request| {
            let output = format!("from {}", request.stage);
            requests.push((label, request));
            std::future::ready(Ok(output))
        });
        let mut future = std::pin::pin!(future);
        match future
            .as_mut()
            .poll(&mut std::task::Context::from_waker(std::task::Waker::noop()))
        {
            Poll::Ready(result) => result.unwrap(),
            Poll::Pending => unreachable!("fake steps always ready"),
        }
    };
    assert_eq!(run.output, "from review");
    assert_eq!(requests[0].0, "stage-0-draft");
    assert!(requests[1].1.messages[1].content.contains("from draft"));
    assert_eq!(requests[1].1.idempotency_key, format!("{}:1", instance.id));
}

#[test]
fn batch_deduplicates_only_existing_instances() {
    let response = |code| json!({"created": 1, "errors": [{"code": code}]});
    assert_eq!(runtime::verify_batch(&response(10405)).unwrap(), 1);
    assert!(runtime::verify_batch(&response(10415)).is_err());
    assert!(runtime::verify_batch(&json!({"created": 1, "errors": [null]})).is_err());
}

#[test]
fn output_validation_for_known_executors() {
    assert_eq!(
        runtime::worker_ai_output(json!({"choices":[{"message":{"content":"chat"}}]})).unwrap(),
        "chat"
    );
    assert_eq!(
        runtime::worker_ai_output(json!({"response":"legacy"})).unwrap(),
        "legacy"
    );
    assert_eq!(
        runtime::service_output(json!({"output":"runner"})).unwrap(),
        "runner"
    );
    assert!(runtime::service_output(json!({"output":""})).is_err());
    assert_eq!(
        runtime::worker_ai_output(
            json!({"choices":[{"message":{"content":null}}],"response":"legacy"})
        )
        .unwrap(),
        "legacy"
    );
    assert!(runtime::validate_output(&"🌏".repeat(8_001)).is_err());
}
