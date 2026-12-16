use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use anyhow::{Context, Result, anyhow, bail, ensure};
use jsonschema::{Draft, Resource, Validator};
use serde_json::Value;
use sha2::{Digest, Sha256};
use yaml_rust2::parser::{Event, Parser};

use crate::calendar::Calendar;
use crate::{Job, MAX_PLAN_BYTES, MAX_SCHEDULES, MAX_STAGES, Run, Stage};

const SCHEMA_BASE: &str = "https://foreman.invalid/spec/";
const COMMON: &str = include_str!("../vendor/warp/common.schema.json");
const FACTORY: &str = include_str!("../vendor/warp/factory.schema.json");
const WORKER: &str = include_str!("../vendor/warp/worker.schema.json");
const AUTOMATION: &str = include_str!("../vendor/warp/automation.schema.json");

fn schema(src: &str) -> Validator {
    let data: Value = serde_json::from_str(src).expect("bundled spec is valid JSON");
    let common: Value = serde_json::from_str(COMMON).expect("bundled common spec is valid JSON");
    // Register all referenced schemas locally. No HTTP retrieval in the compiler.
    jsonschema::options()
        .with_draft(Draft::Draft202012)
        .with_base_uri(format!("{SCHEMA_BASE}resource.schema.json"))
        .with_resource(
            format!("{SCHEMA_BASE}common.schema.json"),
            Resource::from_contents(common).expect("common JSON Schema"),
        )
        .build(&data)
        .expect("resolve bundled resource schema")
}

static FACTORY_VALIDATOR: LazyLock<Validator> = LazyLock::new(|| schema(FACTORY));
static WORKER_VALIDATOR: LazyLock<Validator> = LazyLock::new(|| schema(WORKER));
static AUTOMATION_VALIDATOR: LazyLock<Validator> = LazyLock::new(|| schema(AUTOMATION));

pub fn compile(root: &Path) -> Result<Vec<Job>> {
    let mut all = Vec::new();
    for name in children(root, false)? {
        all.extend(factory(&root.join(&name), &name).with_context(|| format!("Factory {name}"))?);
        ensure!(
            all.len() <= MAX_SCHEDULES,
            "Maximum {MAX_SCHEDULES} enabled schedules per deployment"
        );
    }
    Ok(all)
}

pub fn root_from_env() -> PathBuf {
    std::env::var_os("FACTORIES_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("examples"))
}

fn read(file: &Path) -> Result<String> {
    let stat = fs::symlink_metadata(file).with_context(|| format!("Read {}", file.display()))?;
    ensure!(
        stat.is_file() && stat.len() <= 131_072,
        "Expected regular file <= 128 KiB: {}",
        file.display()
    );
    Ok(fs::read_to_string(file)?
        .replace("\r\n", "\n")
        .replace('\r', "\n"))
}

fn children(dir: &Path, optional: bool) -> Result<Vec<String>> {
    let metadata = match fs::symlink_metadata(dir) {
        Ok(metadata) => metadata,
        Err(e) if e.kind() == ErrorKind::NotFound && optional => return Ok(Vec::new()),
        Err(e) => return Err(e).with_context(|| format!("Read {}", dir.display())),
    };
    ensure!(metadata.is_dir(), "Not a real directory: {}", dir.display());
    let mut names = Vec::new();
    for entry in fs::read_dir(dir)? {
        let name = entry?
            .file_name()
            .into_string()
            .map_err(|_| anyhow!("Expected UTF-8 name in {}", dir.display()))?;
        if !name.starts_with('.') {
            names.push(name);
        }
    }
    // Keep JS baseline's ascending UTF-16 order, even for non-ASCII names.
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    Ok(names)
}

struct ResourceFile {
    config: Value,
    body: String,
}

fn resource(file: &Path, validator: &Validator, frontmatter: bool) -> Result<ResourceFile> {
    (|| -> Result<_> {
        let text = read(file)?;
        let mut lines = text.split_inclusive('\n');
        let (mut config, mut body) = (String::new(), String::new());
        if frontmatter {
            ensure!(
                lines
                    .next()
                    .is_some_and(|line| line.trim_end_matches('\n') == "---"),
                "Missing opening YAML frontmatter fence"
            );
            let mut ended = false;
            for line in &mut lines {
                if line.trim_end_matches('\n') == "---" {
                    ended = true;
                    break;
                }
                config.push_str(line);
            }
            ensure!(ended, "Missing closing YAML frontmatter fence");
            body = lines.collect();
            if config.trim().is_empty() {
                config = "{}".to_owned();
            }
        } else {
            config = text;
        }
        // Deserialize to a YAML mapping first: this rejects duplicate keys rather
        // than silently overwriting them in a JSON object map.
        let mut parser = Parser::new_from_str(&config);
        loop {
            match parser.next_token()?.0 {
                Event::Alias(_) => bail!("YAML aliases are not supported"),
                Event::StreamEnd => break,
                _ => {}
            }
        }
        let yaml: serde_yaml_ng::Value = serde_yaml_ng::from_str(&config)?;
        let config = serde_json::to_value(yaml)?;
        validator.validate(&config).map_err(|e| anyhow!("{e}"))?;
        Ok(ResourceFile { config, body })
    })()
    .with_context(|| format!("Parse {}", file.display()))
}

fn resources(
    root: &Path,
    kind: &str,
    validator: &Validator,
) -> Result<Vec<(String, ResourceFile)>> {
    let dir = root.join(format!("{kind}s"));
    children(&dir, false)?
        .into_iter()
        .map(|name| {
            let resource_dir = dir.join(&name);
            let parts = children(&resource_dir, false)?;
            let filename = format!("{kind}.md");
            ensure!(
                parts == [filename.as_str()],
                "Expected only {filename} in {name}"
            );
            Ok((
                name,
                resource(&resource_dir.join(filename), validator, true)?,
            ))
        })
        .collect()
}

fn only(value: &Value, keys: &[&str], location: &str) -> Result<()> {
    let obj = value
        .as_object()
        .ok_or_else(|| anyhow!("Expected mapping: {location}"))?;
    for key in obj.keys() {
        ensure!(
            keys.contains(&key.as_str()),
            "{location}: unsupported field {key}"
        );
    }
    Ok(())
}

fn key<'a>(data: &'a Value, name: &str) -> Result<&'a str> {
    data.get(name)
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("Expected text field {name}"))
}

fn slug(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

fn prompt_at(root: &Path, definition: &Value) -> Result<String> {
    if let Some(prompt) = definition.as_str() {
        return Ok(prompt.to_owned());
    }
    only(definition, &["file"], "prompt")?;
    let path = key(definition, "file")?;
    let id = path
        .strip_prefix("stages/")
        .and_then(|p| p.strip_suffix(".md"));
    ensure!(id.is_some_and(slug), "Unsafe stage prompt path");
    children(&root.join("stages"), false)?;
    read(&root.join(path))
}

struct BlueprintStage {
    name: String,
    worker: String,
    instruction: String,
    to: String,
}

type Graph = BTreeMap<String, BlueprintStage>;

fn graph_for(
    root: &Path,
    graph: &Value,
    workers: &BTreeMap<String, ResourceFile>,
    foreman: &str,
) -> Result<Graph> {
    let mut stages = Graph::new();
    if graph.is_null() {
        return Ok(stages);
    }
    only(graph, &["worker", "start", "stages"], "blueprint")?;
    only(&graph["start"], &["to"], "blueprint.start")?;
    ensure!(
        key(graph, "worker")? == foreman,
        "Blueprint root must be the foreman"
    );
    for (id, stage) in graph["stages"]
        .as_object()
        .context("Expected blueprint stages")?
    {
        only(
            stage,
            &[
                "displayName",
                "description",
                "worker",
                "prompt",
                "to",
                "inputs",
                "outputs",
            ],
            id,
        )?;
        let worker = key(stage, "worker")?;
        ensure!(
            workers.contains_key(worker),
            "Unknown stage worker: {worker}"
        );
        let to = stage["to"]
            .as_str()
            .with_context(|| format!("Conditional transitions unsupported: {id}"))?;
        ensure!(id.len() <= 64 && slug(id), "Use a simple stage slug: {id}");
        let prompt = prompt_at(root, &stage["prompt"])?;
        let instruction = [
            stage["inputs"].as_str().unwrap_or_default(),
            &prompt,
            stage["outputs"].as_str().unwrap_or_default(),
        ]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
        stages.insert(
            id.clone(),
            BlueprintStage {
                name: id.clone(),
                worker: worker.to_owned(),
                instruction,
                to: to.to_owned(),
            },
        );
    }
    ensure!(
        graph["start"]["to"]
            .as_str()
            .is_some_and(|s| stages.contains_key(s)),
        "Invalid or conditional start.to"
    );
    for id in stages.keys() {
        follow(&stages, id)?;
    }
    Ok(stages)
}

fn follow<'a>(stages: &'a Graph, name: &str) -> Result<Vec<&'a BlueprintStage>> {
    ensure!(stages.contains_key(name), "Unknown stage: {name}");
    let mut seen = HashSet::new();
    let mut path = Vec::new();
    let mut current = name.to_owned();
    while current != "end" {
        let stage = stages
            .get(&current)
            .with_context(|| format!("Missing transition target: {current}"))?;
        ensure!(
            seen.insert(stage.name.as_str()) && path.len() < MAX_STAGES,
            "Cycle or more than {MAX_STAGES} stages"
        );
        path.push(stage);
        current.clone_from(&stage.to);
    }
    Ok(path)
}

fn factory(root: &Path, name: &str) -> Result<Vec<Job>> {
    let files = children(root, false)?;
    let supported = [
        "factory.yaml",
        "factory.yml",
        "workers",
        "automations",
        "stages",
        "README.md",
    ];
    if let Some(unknown) = files.iter().find(|n| !supported.contains(&n.as_str())) {
        bail!("unsupported factory resource {unknown}");
    }
    let roots: Vec<_> = files
        .iter()
        .filter(|name| ["factory.yaml", "factory.yml"].contains(&name.as_str()))
        .collect();
    ensure!(
        roots.len() == 1,
        "Expected exactly one factory.yaml or factory.yml"
    );
    let f = resource(&root.join(roots[0]), &FACTORY_VALIDATOR, false)?.config;
    only(
        &f,
        &[
            "schemaVersion",
            "name",
            "description",
            "repositories",
            "workerDefaults",
            "blueprint",
        ],
        name,
    )?;
    ensure!(
        f["schemaVersion"] == "0.2.0",
        "Expected schemaVersion: 0.2.0"
    );
    ensure!(
        f["repositories"].as_array().is_some_and(Vec::is_empty),
        "Repository checkout is not implemented"
    );
    let defaults = &f["workerDefaults"];
    only(defaults, &["model"], "workerDefaults")?;
    let default_model = key(defaults, "model")?;

    let workers: BTreeMap<_, _> = resources(root, "worker", &WORKER_VALIDATOR)?
        .into_iter()
        .collect();
    for (id, worker) in &workers {
        only(&worker.config, &["description", "workerRole", "model"], id)?;
    }
    let leaders: Vec<_> = workers
        .iter()
        .filter(|(_, w)| w.config["workerRole"] == "foreman")
        .collect();
    ensure!(leaders.len() == 1, "Expected exactly one foreman");
    let foreman = leaders[0].0.as_str();
    let graph = graph_for(root, &f["blueprint"], &workers, foreman)?;

    let mut jobs = Vec::new();
    for (
        automation,
        ResourceFile {
            config: a,
            body: task,
        },
    ) in resources(root, "automation", &AUTOMATION_VALIDATOR)?
    {
        only(
            &a,
            &[
                "displayName",
                "enabled",
                "worker",
                "stage",
                "model",
                "triggers",
            ],
            &automation,
        )?;
        let direct = BlueprintStage {
            name: "task".into(),
            worker: a["worker"].as_str().unwrap_or(foreman).to_owned(),
            instruction: String::new(),
            to: "end".to_owned(),
        };
        let steps = match a["stage"].as_str() {
            Some(stage) => follow(&graph, stage)?,
            None => vec![&direct],
        };
        let mut stages = Vec::with_capacity(steps.len());
        for step in steps {
            let worker = workers
                .get(&step.worker)
                .with_context(|| format!("Unknown worker {}", step.worker))?;
            let model = a["model"]
                .as_str()
                .or_else(|| worker.config["model"].as_str())
                .unwrap_or(default_model);
            stages.push(Stage {
                name: step.name.clone(),
                worker: step.worker.clone(),
                instruction: step.instruction.clone(),
                model: model.to_owned(),
                system: worker.body.clone(),
            });
        }

        let mut seen = HashSet::new();
        for trigger in a["triggers"].as_array().context("Missing triggers")? {
            only(trigger, &["provider", "event", "schedule"], &automation)?;
            ensure!(
                trigger["provider"] == "schedule" && trigger["event"] == "cron_fired",
                "Only schedule.cron_fired is supported"
            );
            let schedule = &trigger["schedule"];
            only(schedule, &["name", "cron"], &automation)?;
            let name_value = schedule["name"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            ensure!(
                seen.insert(name_value),
                "Duplicate or unnamed schedule in {automation}"
            );
            let run = Run {
                factory: name.to_owned(),
                automation: automation.clone(),
                schedule: name_value.map(str::to_owned),
                task: task.clone(),
                stages: stages.clone(),
            };
            ensure!(
                serde_json::to_vec(&run)?.len() <= MAX_PLAN_BYTES,
                "Plan exceeds 24 KiB"
            );
            let calendar = Calendar::parse(key(schedule, "cron")?)?;
            let identity = serde_json::to_vec(&(name, &automation, name_value))?;
            let digest = format!("{:x}", Sha256::digest(identity));
            if a["enabled"] != false {
                jobs.push(Job {
                    key: digest[..24].to_owned(),
                    calendar,
                    run,
                });
            }
        }
    }
    Ok(jobs)
}
