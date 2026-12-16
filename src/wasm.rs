use std::sync::OnceLock;

use anyhow::{Context, Result, anyhow, bail, ensure};
use js_sys::{Function, Promise, Reflect};
use serde_json::{Value, json};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

use crate::calendar::due;
use crate::runtime::{Request, service_output, verify_batch, work, worker_ai_output};
use crate::{Job, Params};

static MANIFEST: OnceLock<Vec<Job>> = OnceLock::new();

fn js_error(error: anyhow::Error) -> JsValue {
    js_sys::Error::new(&format!("{error:#}")).into()
}

fn bridge_error(error: JsValue) -> anyhow::Error {
    let message = error
        .as_string()
        .or_else(|| {
            Reflect::get(&error, &"message".into())
                .ok()
                .and_then(|s| s.as_string())
        })
        .unwrap_or_else(|| "Cloudflare host callback failed".to_owned());
    anyhow!(message)
}

async fn invoke(callback: &Function, first: JsValue, second: JsValue) -> Result<JsValue> {
    let promise = callback
        .call2(&JsValue::UNDEFINED, &first, &second)
        .map_err(bridge_error)?;
    JsFuture::from(Promise::resolve(&promise))
        .await
        .map_err(bridge_error)
}

fn value(input: JsValue) -> Result<Value> {
    let serialized = input.as_string().context("Expected JSON text from host")?;
    Ok(serde_json::from_str(&serialized)?)
}

#[wasm_bindgen]
pub async fn scheduled(scheduled_time: f64, create_batch: Function) -> Result<u32, JsValue> {
    async {
        ensure!(
            scheduled_time.is_finite() && scheduled_time.abs() <= 8_640_000_000_000_000.0,
            "Invalid scheduled time"
        );
        let manifest = MANIFEST.get_or_init(|| {
            serde_json::from_str(include_str!("../build/manifest.json"))
                .expect("valid compiled manifest")
        });
        let instances = due(manifest, scheduled_time as i64)?;
        if instances.is_empty() {
            return Ok(0);
        }
        let result = invoke(
            &create_batch,
            serde_json::to_string(&instances)?.into(),
            JsValue::UNDEFINED,
        )
        .await?;
        Ok(verify_batch(&value(result)?)? as u32)
    }
    .await
    .map_err(js_error)
}

#[wasm_bindgen]
pub async fn workflow(
    payload: String,
    instance_id: String,
    step: Function,
) -> Result<String, JsValue> {
    async {
        let params: Params = serde_json::from_str(&payload)?;
        let step = &step;
        let output = work(params, &instance_id, |label, request| async move {
            let serialized = serde_json::to_string(&request)?;
            invoke(step, label.into(), serialized.into())
                .await?
                .as_string()
                .context("Expected text result from durable step")
        })
        .await?;
        Ok(serde_json::to_string(&output)?)
    }
    .await
    .map_err(js_error)
}

#[wasm_bindgen]
pub async fn execute(
    request: String,
    config: String,
    run_ai: Function,
    post: Function,
) -> Result<String, JsValue> {
    async {
        let request: Request = serde_json::from_str(&request)?;
        let config: Value = serde_json::from_str(&config)?;
        match config["executor"].as_str().unwrap_or_default() {
            "workers-ai" => {
                let params = json!({"messages": request.messages, "max_completion_tokens": 512});
                let output = invoke(&run_ai, request.model.into(),
                    serde_json::to_string(&params)?.into()).await?;
                worker_ai_output(value(output)?)
            }
            method @ ("service" | "https") => {
                let mut headers = json!({"Content-Type":"application/json",
                    "Idempotency-Key": request.idempotency_key});
                let url = if method == "https" {
                    let raw = config["runnerUrl"].as_str().unwrap_or_default();
                    let token = config["runnerToken"].as_str().unwrap_or_default();
                    let url = web_sys::Url::new(raw).ok()
                        .context("HTTPS runner needs an HTTPS URL and RUNNER_TOKEN")?;
                    ensure!(url.protocol() == "https:" && url.username().is_empty()
                        && url.password().is_empty() && !token.is_empty(),
                        "HTTPS runner needs an HTTPS URL and RUNNER_TOKEN");
                    headers["Authorization"] = format!("Bearer {token}").into();
                    raw
                } else {
                    "https://runner.internal/run"
                };
                let options = json!({"url":url,"timeoutMs":90000,"init":{
                    "method":"POST","redirect":"manual","headers":headers,"body":serde_json::to_string(&request)?
                }});
                let output = invoke(&post, method.into(), serde_json::to_string(&options)?.into()).await?;
                service_output(value(output)?)
            }
            _ => bail!("Unknown executor"),
        }
    }.await.map_err(js_error)
}
