//! Bounded asynchronous operation handles for agent clients with short tool timeouts.
use crate::{
    engine::Engine,
    error::{EngineError, ErrorCode},
    operation::{self, CommitReceipt, Phase, ProgressEvent, Unit},
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
pub const COMMANDS: &[&str] = &[
    "wmts_rasters",
    "map_rasters",
    "terrain_mesh",
    "si_run",
    "assist_explain",
    "assist_tags",
    "client_call",
    "open",
    "import_preview",
    "file_probe",
    "gis_load",
    "export_selected",
    "gis_connect",
    "gis_refresh",
    "gis_import_preview",
    "import_validate",
    "import_review",
    "import_rejections_export",
    "import_commit",
    "analyze",
    "analysis_execute",
    "query",
    "display_data",
    "aggregate",
    "statistics",
    "field_profile",
    "pattern_scan",
    "analytics_run",
    "space_time_aggregate",
    "aggregate_apply",
    "save",
    "export",
];
pub type Jobs = Arc<Mutex<BTreeMap<String, Job>>>;
const RESULT_BUDGET: usize = 16 * 1024 * 1024;
const DEFAULT_RESULT_LIMIT: usize = 4 * 1024 * 1024;
#[derive(Clone, Copy, serde::Serialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum JobStatus {
    Queued,
    Running,
    Completed,
    Cancelled,
    Failed,
}
impl JobStatus {
    fn active(self) -> bool {
        matches!(self, Self::Queued | Self::Running)
    }
}

pub struct Job {
    pub command: String,
    pub status: JobStatus,
    pub cancelled: Arc<AtomicBool>,
    pub progress: ProgressEvent,
    pub message: String,
    pub result: Option<Value>,
    result_bytes: usize,
    receipt: Option<CommitReceipt>,
    pub error: Option<EngineError>,
    pub scope: Option<PathBuf>,
    pub created: String,
}

#[derive(serde::Serialize, schemars::JsonSchema)]
pub(crate) struct JobMetadata<'a> {
    job_id: &'a str,
    command: &'a str,
    status: JobStatus,
    progress: u64,
    total: Option<u64>,
    message: &'a str,
    progress_event: ProgressEvent,
    created: &'a str,
    has_result: bool,
    cancel_requested: bool,
    commit_receipt: Option<&'a CommitReceipt>,
    error: Option<&'a EngineError>,
}

fn metadata(id: &str, job: &Job) -> Value {
    let mut event = job.progress;
    event.phase = match job.status {
        JobStatus::Queued => Phase::Queued,
        JobStatus::Running => event.phase,
        JobStatus::Completed => Phase::Completed,
        JobStatus::Cancelled => Phase::Cancelled,
        JobStatus::Failed => Phase::Failed,
    };
    event.sequence = event
        .sequence
        .saturating_add(u64::from(!job.status.active()));
    json!(JobMetadata {
        job_id: id,
        command: &job.command,
        status: job.status,
        progress: event.completed,
        total: event.total,
        message: &job.message,
        progress_event: event,
        created: &job.created,
        has_result: job.result.is_some(),
        cancel_requested: job.cancelled.load(Ordering::Relaxed),
        commit_receipt: job.receipt.as_ref(),
        error: job.error.as_ref(),
    })
}
pub fn invoke(engine: &Engine, command: &str, args: Value) -> Result<Value, String> {
    if command == "job_start" {
        let command = args["command"].as_str().unwrap().to_owned();
        let arguments = args.get("arguments").cloned().unwrap_or(json!({}));
        if !COMMANDS.contains(&command.as_str()) {
            return Err("Invalid asynchronous job command".into());
        }
        crate::schema::validate(&command, &arguments)?;
        let scope = crate::operation::scope();
        let workspace = crate::operation::workspace()
            .map(Ok)
            .unwrap_or_else(|| engine.workspace_identity())?;
        let mut jobs = engine.jobs.lock().map_err(|_| "Job registry unavailable")?;
        if jobs.values().filter(|j| j.status.active()).count() >= 16 {
            return Err("RESOURCE_LIMIT: at most 16 queued/running jobs".into());
        }
        while jobs.len() >= 64 {
            let oldest = jobs
                .iter()
                .filter(|(_, j)| !j.status.active())
                .min_by_key(|(_, j)| &j.created)
                .map(|(id, _)| id.clone())
                .ok_or("Job registry is full")?;
            jobs.remove(&oldest);
        }
        // Reserve space before starting writes. A read completing concurrently
        // must never consume the space needed to report a committed operation.
        let result_limit = if matches!(command.as_str(), "wmts_rasters" | "map_rasters") {
            8 * 1024 * 1024
        } else {
            DEFAULT_RESULT_LIMIT
        };
        let reserved =
            if crate::schema::is_mutation(&command, &arguments) || command == "analytics_run" {
                result_limit
            } else {
                0
            };
        if reserved > 0
            && jobs.values().map(|job| job.result_bytes).sum::<usize>() + reserved > RESULT_BUDGET
        {
            return Err("RESOURCE_LIMIT: insufficient job result space; release completed jobs before starting this operation".into());
        }
        let mut random = [0u8; 16];
        getrandom::fill(&mut random).map_err(|e| e.to_string())?;
        let id: String = random.iter().map(|b| format!("{b:02x}")).collect();
        let cancelled = Arc::new(AtomicBool::new(false));
        jobs.insert(
            id.clone(),
            Job {
                command: command.clone(),
                status: JobStatus::Queued,
                cancelled: cancelled.clone(),
                progress: ProgressEvent {
                    phase: Phase::Queued,
                    completed: 0,
                    total: None,
                    unit: Unit::Items,
                    sequence: 0,
                },
                message: "Queued".into(),
                result: None,
                result_bytes: reserved,
                receipt: None,
                error: None,
                scope: scope.clone(),
                created: jiff::Timestamp::now().to_string(),
            },
        );
        let response = metadata(&id, jobs.get(&id).unwrap());
        drop(jobs);
        let engine = engine.clone();
        let job_id = id.clone();
        std::thread::spawn(move || {
            let registry = engine.jobs.clone();
            let progress_id = job_id.clone();
            let progress = move |phase, unit, completed, total, message: &str| {
                if let Ok(mut jobs) = registry.lock() {
                    if let Some(job) = jobs.get_mut(&progress_id) {
                        job.status = JobStatus::Running;
                        job.progress = ProgressEvent {
                            phase,
                            completed,
                            total,
                            unit,
                            sequence: job.progress.sequence.saturating_add(1),
                        };
                        job.message = message.into();
                    }
                }
            };
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                operation::with_context(
                    operation::Context {
                        cancelled: cancelled.clone(),
                        progress: None,
                        scope,
                    },
                    || {
                        operation::with_progress_observer(progress, || {
                            operation::with_workspace(workspace, || {
                                engine.invoke(&command, arguments)
                            })
                        })
                    },
                )
            }))
            .unwrap_or_else(|_| Err("OPERATION_FAILED: background worker failed".into()));
            let chat_owned =
                command == "si_run" && engine.assistant.chat_finished(&job_id, &result);
            if let Ok(mut jobs) = engine.jobs.lock() {
                let retained: usize = jobs.values().map(|job| job.result_bytes).sum();
                if let Some(job) = jobs.get_mut(&job_id) {
                    let available = RESULT_BUDGET - (retained - job.result_bytes);
                    job.result_bytes = 0;
                    job.receipt = result
                        .as_ref()
                        .ok()
                        .and_then(|v| v.get("commit_receipt"))
                        .filter(|v| v.to_string().len() <= 4096)
                        .and_then(|v| serde_json::from_value(v.clone()).ok());
                    match result {
                        Ok(value) => {
                            let bytes = value.to_string().len();
                            if bytes <= result_limit.min(available) {
                                job.status = JobStatus::Completed;
                                job.message = "Completed".into();
                                job.result_bytes = bytes;
                                job.result = Some(value);
                            } else {
                                job.status = JobStatus::Failed;
                                job.error = Some(EngineError::new(
                                    ErrorCode::ResourceLimit,
                                    "RESOURCE_LIMIT: inspect commit_receipt before retrying; job results exceed 4 MiB per job (8 MiB for rasters) / 16 MiB retained; reduce query budgets or release completed jobs",
                                ));
                            }
                        }
                        Err(e) => {
                            let error = EngineError::from_legacy(e);
                            job.status = if error.code == ErrorCode::Cancelled {
                                JobStatus::Cancelled
                            } else {
                                JobStatus::Failed
                            };
                            job.error = Some(error);
                        }
                    }
                }
                if chat_owned {
                    jobs.remove(&job_id);
                }
            }
        });
        return Ok(response);
    }
    let id = args["job_id"].as_str().unwrap();
    let mut jobs = engine.jobs.lock().map_err(|_| "Job registry unavailable")?;
    let job = jobs.get_mut(id).ok_or("Job not found or expired")?;
    if crate::operation::scope().is_some() && crate::operation::scope() != job.scope {
        return Err("Job is outside the current filesystem scope".into());
    }
    match command {
        "job_cancel" => {
            job.cancelled.store(true, Ordering::Relaxed);
            Ok(metadata(id, job))
        }
        "job_status" => Ok(metadata(id, job)),
        "job_result" => {
            let mut value = metadata(id, job);
            value["result"] = job.result.clone().unwrap_or(Value::Null);
            Ok(value)
        }
        "job_release" => {
            if job.status.active() {
                return Err("CONFLICT: cancel and wait for the job before releasing it".into());
            }
            jobs.remove(id);
            Ok(json!({"released":true,"job_id":id}))
        }
        _ => Err("Unknown job operation".into()),
    }
}
