// Compiled against Foreman's real library by check.sh (no extra Cargo target).
use foreman_cf::{
    Job, Run, Stage,
    calendar::{Calendar, due},
    runtime::{verify_batch, work},
};
use serde_json::{Value, json};
use std::{
    future::{Future, ready},
    task::{Context, Poll, Waker},
};

fn run_now<F: Future>(future: F) -> F::Output {
    let mut future = std::pin::pin!(future);
    match future
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
    {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("the in-memory test executor must resolve immediately"),
    }
}

fn main() {
    let stages = ["collect", "review", "publish"]
        .into_iter()
        .map(|name| Stage {
            name: name.into(),
            worker: "worker".into(),
            model: "model".into(),
            system: String::new(),
            instruction: String::new(),
        })
        .collect::<Vec<_>>();
    let jobs = [("every", "* * * * *"), ("even", "*/2 * * * *")].map(|(name, cron)| Job {
        key: name.into(),
        calendar: Calendar::parse(cron).unwrap(),
        run: Run {
            factory: "fixture".into(),
            automation: "report".into(),
            schedule: Some(name.into()),
            task: "prepare a report".into(),
            stages: stages.clone(),
        },
    });
    for time in [
        -120001, -120000, -60001, -60000, -1, 0, 1, 0, 59999, 60000, 119999, 120000, 120001,
    ] {
        println!(
            "{}",
            json!({"kind":"due", "time":time, "invocations":due(&jobs, time).unwrap()})
        );
    }
    let invocation = due(&jobs[..1], 0).unwrap().remove(0);
    for mode in ["ok", "executor-error", "invalid-output"] {
        let mut trace: Vec<Value> = Vec::new();
        let output = run_now(work(
            invocation.params.clone(),
            &invocation.id,
            |step, request| {
                trace.push(json!({
                    "step":step, "stage":request.stage,
                    "key":request.idempotency_key,
                    "user":request.messages[1].content,
                }));
                ready(match (mode, request.stage.as_str()) {
                    ("executor-error", "review") => Err(anyhow::anyhow!("injected error")),
                    ("invalid-output", "review") => Ok("   ".into()),
                    (_, stage) => Ok(format!("result of {stage}")),
                })
            },
        ));
        println!(
            "{}",
            json!({
                "kind":"work", "mode":mode, "trace":trace,
                "ok":output.is_ok(), "output":output.ok().map(|o| o.output)
            })
        );
    }
    for code in [10405, 10415, 99999] {
        let checked = verify_batch(&json!({"created":0,"errors":[{"code":code}]}));
        println!(
            "{}",
            json!({"kind":"batch", "code":code, "accepted":checked.ok()})
        );
    }
}
