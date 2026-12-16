use serde_json::Value;
use std::fs;
use std::path::Path;
use std::process::{Command, Output};

const EXE: &str = env!("CARGO_BIN_EXE_foreman-cf");
const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/cli");

fn run(cwd: &Path, factories: &Path, args: &[&str]) -> Output {
    Command::new(EXE)
        .current_dir(cwd)
        .env("FACTORIES_DIR", factories)
        .args(args)
        .output()
        .expect("run Foreman binary")
}

fn success(output: Output) -> Output {
    assert!(
        output.status.success(),
        "Foreman failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    output
}

#[test]
fn public_plan_matches_reviewed_goldens() {
    let cwd = tempfile::tempdir().unwrap();
    let factories = Path::new(FIXTURES).join("factories");
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("fixtures/cli/plan-golden.json")).unwrap();

    for case in cases {
        let time = case["time"].as_str().unwrap();
        let output = success(run(cwd.path(), &factories, &["plan", time]));
        assert!(output.stderr.is_empty(), "{time}");
        let plan: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(plan, case["plan"], "{time}");
    }
    assert!(
        !cwd.path().join("build").exists(),
        "plan must not compile any deployment artifacts"
    );
}

#[test]
fn invalid_utc_input_is_rejected_without_returning_a_plan() {
    let cwd = tempfile::tempdir().unwrap();
    let factories = Path::new(FIXTURES).join("factories");
    for (time, diagnostic) in [
        ("2026-12-16T15:30:00+07:00", "ending in Z"),
        ("2026-02-30T08:30:00Z", "Invalid ISO 8601 timestamp"),
    ] {
        let output = run(cwd.path(), &factories, &["plan", time]);
        assert!(!output.status.success(), "{time}");
        assert!(output.stdout.is_empty(), "{time}");
        assert!(
            String::from_utf8_lossy(&output.stderr).contains(diagnostic),
            "{time}"
        );
    }
}

fn copy_fixture(from: &Path, to: &Path) {
    fs::create_dir(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_fixture(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), target).unwrap();
        }
    }
}

#[test]
fn build_is_deterministic_and_invalid_rebuild_keeps_the_last_manifest() {
    let cwd = tempfile::tempdir().unwrap();
    let factories = cwd.path().join("isolated-factories");
    copy_fixture(&Path::new(FIXTURES).join("factories"), &factories);

    let status = success(run(cwd.path(), &factories, &["build"]));
    assert_eq!(
        String::from_utf8_lossy(&status.stdout).trim(),
        "Compiled 4 enabled schedules"
    );
    let manifest = cwd.path().join("build/manifest.json");
    let first = fs::read(&manifest).unwrap();
    let jobs: Vec<Value> = serde_json::from_slice(&first).unwrap();
    assert_eq!(jobs.len(), 4);
    let digest = &jobs[0]["run"];
    assert_eq!(digest["stages"][0]["model"], "fixture-default");
    assert_eq!(digest["stages"][1]["model"], "fixture-editor");
    assert_eq!(
        digest["stages"][1]["instruction"],
        "Revise the exercise for a beginning engineer.\n"
    );
    assert_eq!(jobs[3]["run"]["stages"][0]["model"], "fixture-override");

    success(run(cwd.path(), &factories, &["build"]));
    assert_eq!(fs::read(&manifest).unwrap(), first);

    let config = factories.join("studio/automations/digest/automation.md");
    let invalid = fs::read_to_string(&config)
        .unwrap()
        .replace("name: midweek", "name: weekdays");
    fs::write(config, invalid).unwrap();

    let output = run(cwd.path(), &factories, &["build"]);
    assert!(!output.status.success());
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("Duplicate or unnamed schedule in digest")
    );
    assert_eq!(
        fs::read(manifest).unwrap(),
        first,
        "failed validation must not overwrite deployed plan"
    );
    assert!(!cwd.path().join("build/manifest.tmp").exists());
}
