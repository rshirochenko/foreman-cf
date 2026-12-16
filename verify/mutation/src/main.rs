//! Small, deterministic fault set for the native Foreman public API.
//! No regex substitutions, source checkout edits, or production calls.
use anyhow::{Context, Result, ensure};
use std::fs;
use std::ops::Range;
use std::path::Path;
use std::process::{Command, Output};
use syn::{Expr, spanned::Spanned, visit::Visit};

struct Fault {
    id: &'static str,
    path: &'static str,
    original: &'static str,
    replacement: &'static str,
    witness: &'static str,
}

const CRON: &str = "cron_numeric_alias_utc_day_or_and_ranges";
const CALENDAR: &str = "src/calendar.rs";
const RUNTIME: &str = "src/runtime.rs";
const FAULTS: &[Fault] = &[
    Fault {
        id: "restricted-day-and",
        path: CALENDAR,
        original: "day || weekday",
        replacement: "day && weekday",
        witness: CRON,
    },
    Fault {
        id: "wildcard-day-or",
        path: CALENDAR,
        original: "day && weekday",
        replacement: "day || weekday",
        witness: CRON,
    },
    Fault {
        id: "sunday-alias",
        path: CALENDAR,
        original: "weekday >> 7",
        replacement: "weekday >> 6",
        witness: CRON,
    },
    Fault {
        id: "ignore-minute",
        path: CALENDAR,
        original: "self.minutes & (1 << time.minute()) != 0",
        replacement: "true",
        witness: "same_hour_nonmatching_minute_is_not_due",
    },
    Fault {
        id: "truncate-before-epoch",
        path: CALENDAR,
        original: "scheduled_time_ms.div_euclid(60_000)",
        replacement: "scheduled_time_ms / 60_000",
        witness: "negative_timestamp_floors_to_the_previous_minute",
    },
    Fault {
        id: "run-disabled",
        path: "src/compiler.rs",
        original: r#"a["enabled"] != false"#,
        replacement: "true",
        witness: "workers_inherit_model_automation_can_override_and_disable",
    },
    Fault {
        id: "wrong-duplicate-code",
        path: RUNTIME,
        original: r#"code != "10405""#,
        replacement: r#"code != "10415""#,
        witness: "batch_deduplicates_only_existing_instances",
    },
    Fault {
        id: "lose-handoff",
        path: RUNTIME,
        original: "previous.is_empty()",
        replacement: "true",
        witness: "workflow_request_order_handoff_key_and_output",
    },
    Fault {
        id: "discard-chat-response",
        path: RUNTIME,
        original: "!v.is_null()",
        replacement: "v.is_null()",
        witness: "output_validation_for_known_executors",
    },
];

struct Sites {
    needle: Expr,
    positions: Vec<Range<usize>>,
}

impl<'ast> Visit<'ast> for Sites {
    fn visit_expr(&mut self, expr: &'ast Expr) {
        if *expr == self.needle {
            self.positions.push(expr.span().byte_range());
        }
        syn::visit::visit_expr(self, expr);
    }
}

// Match whole Rust expression nodes, not comments, string literals or formatting.
fn mutate(source: &str, before: &str, after: &str) -> Result<String> {
    let mut sites = Sites {
        needle: syn::parse_str(before)?,
        positions: Vec::new(),
    };
    ensure!(
        sites.needle != syn::parse_str::<Expr>(after)?,
        "inert fault"
    );
    sites.visit_file(&syn::parse_file(source)?);
    ensure!(
        sites.positions.len() == 1,
        "expected exactly one AST site for {before:?}, found {}. Review the fault after refactoring.",
        sites.positions.len()
    );
    let mut mutant = source.to_owned();
    mutant.replace_range(sites.positions[0].clone(), after);
    syn::parse_file(&mutant)?;
    Ok(mutant)
}

fn copy_tree(from: &Path, to: &Path) -> Result<()> {
    let kind = fs::symlink_metadata(from)?.file_type();
    if kind.is_dir() {
        fs::create_dir(to)?;
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            copy_tree(&entry.path(), &to.join(entry.file_name()))?;
        }
    } else {
        ensure!(kind.is_file(), "not a regular file: {}", from.display());
        fs::copy(from, to)?;
    }
    Ok(())
}

fn run_tests(dir: &Path, witness: Option<&str>) -> Result<Output> {
    let mut cmd = Command::new("cargo");
    cmd.current_dir(dir)
        .env_remove("FACTORIES_DIR")
        .env("CARGO_TARGET_DIR", dir.join("target"))
        .args([
            "test",
            "--frozen",
            "--color",
            "never",
            "--no-fail-fast",
            "--test",
            "foreman",
            "--test",
            "mutation_boundaries",
            "--",
            "--test-threads=1",
            "--format",
            "pretty",
        ]);
    if let Some(name) = witness {
        cmd.args(["--exact", name]);
    }
    Ok(cmd.output()?)
}

fn killed(code: Option<i32>, stdout: &str, name: &str) -> bool {
    code == Some(101)
        && stdout
            .lines()
            .any(|s| s == format!("test {name} ... FAILED"))
        && stdout
            .lines()
            .any(|s| s.starts_with("test result: FAILED."))
}

fn report_error(result: &Output) -> String {
    format!(
        "{}\n{}",
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr)
    )
}

fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let filter = args.next();
    let selected = FAULTS
        .iter()
        .filter(|f| filter.as_deref().is_none_or(|s| f.id == s))
        .collect::<Vec<_>>();
    ensure!(
        args.next().is_none() && !selected.is_empty(),
        "Expected zero arguments or one known fault ID"
    );
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()?;
    let scratch = tempfile::tempdir()?;
    let dir = scratch.path();
    for entry in [
        "src",
        "tests",
        "examples",
        "vendor",
        "Cargo.toml",
        "Cargo.lock",
    ] {
        copy_tree(&root.join(entry), &dir.join(entry))?;
    }
    let baseline = run_tests(dir, None).context("running unmodified baseline")?;
    ensure!(
        baseline.status.success(),
        "Baseline failed. If dependencies are missing, run cargo fetch --locked first.\n{}",
        report_error(&baseline)
    );
    let clean = String::from_utf8_lossy(&baseline.stdout);
    for fault in &selected {
        ensure!(
            clean
                .lines()
                .any(|s| s == format!("test {} ... ok", fault.witness)),
            "Missing passing baseline witness: {}",
            fault.witness
        );
    }
    println!("BASELINE passed; all selected witnesses passed unmodified");
    let mut survivors = Vec::new();
    for fault in &selected {
        let path = dir.join(fault.path);
        let source = fs::read_to_string(&path)?;
        let mutated =
            mutate(&source, fault.original, fault.replacement).with_context(|| fault.id)?;
        fs::write(&path, mutated)?;
        let result = run_tests(dir, Some(fault.witness))?;
        fs::write(&path, source)?;
        let log = String::from_utf8_lossy(&result.stdout);
        if killed(result.status.code(), &log, fault.witness) {
            println!("KILLED   {} by {}", fault.id, fault.witness);
        } else if result.status.success()
            && log
                .lines()
                .any(|s| s == format!("test {} ... ok", fault.witness))
        {
            println!(
                "SURVIVED {} in {}: {} => {}. Strengthen {}",
                fault.id, fault.path, fault.original, fault.replacement, fault.witness
            );
            survivors.push(fault.id);
        } else {
            anyhow::bail!(
                "{} was not a witnessed test failure (build error, skipped test or infra failure):\n{}",
                fault.id,
                report_error(&result)
            );
        }
    }
    println!(
        "Killed {}/{} selected mutants",
        selected.len() - survivors.len(),
        selected.len()
    );
    ensure!(survivors.is_empty(), "Surviving mutants: {survivors:?}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ast_matching_ignores_comments_and_strings() {
        let source = "// x || y 💬\nfn f(){ let _ = \"x || y\"; x||y }";
        assert_eq!(
            mutate(source, "x || y", "x && y").unwrap(),
            "// x || y 💬\nfn f(){ let _ = \"x || y\"; x && y }"
        );
        assert!(mutate(source, "x && y", "x || y").is_err());
        assert!(mutate("fn f(){x||y; x||y}", "x || y", "x && y").is_err());
    }

    #[test]
    fn failure_must_be_attributable_to_the_named_witness() {
        let fail = "test one ... FAILED\ntest result: FAILED. 0 passed; 1 failed;";
        assert!(killed(Some(101), fail, "one"));
        assert!(!killed(Some(101), fail, "two"));
        assert!(!killed(Some(101), "error: could not compile", "one"));
        assert!(!killed(None, fail, "one"));
    }
}
