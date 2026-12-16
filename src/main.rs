#[cfg(not(target_arch = "wasm32"))]
fn main() -> anyhow::Result<()> {
    use anyhow::{Context, bail, ensure};
    use chrono::DateTime;
    use foreman_cf::{
        calendar::due,
        compiler::{compile, root_from_env},
    };
    use serde_json::json;
    use std::{env, fs, path::Path};

    let mut args = env::args().skip(1);
    let command = args.next().unwrap_or_else(|| "help".to_owned());
    match command.as_str() {
        "build" => {
            ensure!(args.next().is_none(), "Usage: foreman-cf build");
            let jobs = compile(&root_from_env())?;
            let dir = Path::new("build");
            fs::create_dir_all(dir)?;
            let tmp = dir.join("manifest.tmp");
            fs::write(&tmp, serde_json::to_vec(&jobs)?)?;
            fs::rename(&tmp, dir.join("manifest.json"))?;
            println!("Compiled {} enabled schedules", jobs.len());
        }
        "plan" => {
            let mut timestamp = chrono::DateTime::from(std::time::SystemTime::now());
            if let Some(t) = args.next() {
                ensure!(t.ends_with('Z'), "Use an ISO timestamp in UTC, ending in Z");
                timestamp = DateTime::parse_from_rfc3339(&t)
                    .context("Invalid ISO 8601 timestamp")?
                    .to_utc();
            }
            ensure!(
                args.next().is_none(),
                "Usage: foreman-cf plan [UTC TIMESTAMP]"
            );
            let jobs = compile(&root_from_env())?;
            let plan: Vec<_> = due(&jobs, timestamp.timestamp_millis())?.into_iter().map(|instance| {
                let run = instance.params.run;
                json!({"id": instance.id, "at": instance.params.scheduled_at, "factory": run.factory,
                    "automation": run.automation, "schedule": run.schedule,
                    "stages": run.stages.iter().map(|s| format!("{}:{}", s.name, s.worker)).collect::<Vec<_>>()})
            }).collect();
            println!("{}", serde_json::to_string_pretty(&plan)?);
        }
        "help" | "--help" => println!("foreman-cf build | plan [UTC TIMESTAMP]"),
        _ => bail!("Unknown command: {command}"),
    }
    Ok(())
}

#[cfg(target_arch = "wasm32")]
fn main() {}
