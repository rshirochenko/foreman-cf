pub mod calendar;
pub mod runtime;

#[cfg(not(target_arch = "wasm32"))]
pub mod compiler;
#[cfg(target_arch = "wasm32")]
mod wasm;

use calendar::Calendar;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Job {
    pub key: String,
    pub calendar: Calendar,
    pub run: Run,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Run {
    pub factory: String,
    pub automation: String,
    pub schedule: Option<String>,
    pub task: String,
    pub stages: Vec<Stage>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Stage {
    pub name: String,
    pub worker: String,
    pub model: String,
    pub system: String,
    pub instruction: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Invocation {
    pub id: String,
    pub params: Params,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Params {
    #[serde(flatten)]
    pub run: Run,
    pub scheduled_at: String,
}

pub const MAX_SCHEDULES: usize = 10;
pub const MAX_STAGES: usize = 16;
pub const MAX_PLAN_BYTES: usize = 24_576;
pub const MAX_OUTPUT_CHARS: usize = 16_000;
