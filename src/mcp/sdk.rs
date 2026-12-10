//! Current MCP lifecycle over the existing bounded local stdio channel.
use super::{handle, read_request, rpc_error, write, Engine, Output};
use rmcp::{
    model::{
        ClientNotification, ClientRequest, CustomResult, DiscoverResult, ErrorCode, ErrorData,
        JsonRpcMessage, ProgressNotificationParam, ProtocolVersion, ServerConfig, ServerResult,
    },
    service::{
        NotificationContext, RequestContext, RoleServer, RxJsonRpcMessage, ServerInitializeError,
        Service, ServiceExt, TxJsonRpcMessage,
    },
    transport::Transport,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    future::Future,
    io::{self, BufRead},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Condvar, Mutex,
    },
    time::Duration,
};
use tokio::sync::{mpsc, oneshot, Semaphore};

struct Stdio {
    input: mpsc::Receiver<RxJsonRpcMessage<RoleServer>>,
    output: Output,
    pending: Pending,
}
type Pending = Arc<(Mutex<BTreeSet<String>>, Condvar)>;
const MAX_PENDING: usize = 64;

impl Transport<RoleServer> for Stdio {
    type Error = io::Error;

    fn send(
        &mut self,
        item: TxJsonRpcMessage<RoleServer>,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'static {
        let output = self.output.clone();
        let pending = self.pending.clone();
        async move {
            let id = match &item {
                JsonRpcMessage::Response(response) => Some(&response.id),
                JsonRpcMessage::Error(error) => error.id.as_ref(),
                _ => None,
            };
            let result = write(&item, &output).map_err(io::Error::other);
            if let Some(id) = id {
                pending
                    .0
                    .lock()
                    .map_err(|_| io::Error::other("MCP request registry unavailable"))?
                    .remove(&serde_json::to_string(id)?);
                pending.1.notify_all();
            }
            result
        }
    }

    async fn receive(&mut self) -> Option<RxJsonRpcMessage<RoleServer>> {
        self.input.recv().await
    }

    async fn close(&mut self) -> Result<(), Self::Error> {
        Ok(())
    }
}

struct Server {
    engine: Arc<Engine>,
    root: PathBuf,
    info: ServerConfig,
    execution: Semaphore,
}

impl Service<RoleServer> for Server {
    async fn handle_request(
        &self,
        request: ClientRequest,
        context: RequestContext<RoleServer>,
    ) -> Result<ServerResult, ErrorData> {
        if matches!(request, ClientRequest::DiscoverRequest(_)) {
            return Ok(ServerResult::DiscoverResult(
                DiscoverResult::from_server_info(
                    ProtocolVersion::KNOWN_VERSIONS.to_vec(),
                    self.get_info(),
                ),
            ));
        }
        let cancelled = || ErrorData::new(ErrorCode(-32800), "Request cancelled", None);
        let _permit = tokio::select! {
            _ = context.ct.cancelled() => return Err(cancelled()),
            result = self.execution.acquire() => result.map_err(|e| ErrorData::internal_error(e.to_string(), None))?,
        };
        let mut json = serde_json::to_value(request)
            .map_err(|e| ErrorData::invalid_params(e.to_string(), None))?;
        json["jsonrpc"] = json!("2.0");
        json["id"] = json!(context.id);
        if context.ct.is_cancelled() {
            return Err(cancelled());
        }
        let flag = Arc::new(AtomicBool::new(false));
        let (done, finished) = oneshot::channel::<()>();
        let cancel_flag = flag.clone();
        let cancellation = context.ct.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = cancellation.cancelled() => cancel_flag.store(true, Ordering::Relaxed),
                _ = finished => (),
            }
        });
        let progress = context.meta.get_progress_token().map(|token| {
            let runtime = tokio::runtime::Handle::current();
            let peer = context.peer.clone();
            Arc::new(move |progress: u64, total: Option<u64>, message: &str| {
                let peer = peer.clone();
                let mut params = ProgressNotificationParam::new(token.clone(), progress as f64);
                params.total = total.map(|total| total as f64);
                params.message = Some(message.into());
                runtime.block_on(async move {
                    let _ = peer.notify_progress(params).await;
                });
            }) as Arc<dyn Fn(u64, Option<u64>, &str) + Send + Sync>
        });
        let engine = self.engine.clone();
        let root = self.root.clone();
        let mut reply = tokio::task::spawn_blocking(move || {
            let result = crate::operation::with_context(
                crate::operation::Context {
                    cancelled: flag,
                    progress,
                    scope: None,
                },
                || handle(&engine, &root, json),
            );
            let _ = done.send(());
            result
        })
        .await
        .map_err(|e| ErrorData::internal_error(e.to_string(), None))?
        .ok_or_else(|| ErrorData::internal_error("Missing TimeScope response", None))?;
        if let Some(error) = reply.get("error") {
            return Err(ErrorData::new(
                ErrorCode(error["code"].as_i64().unwrap_or(-32603) as i32),
                error["message"]
                    .as_str()
                    .unwrap_or("TimeScope request failed")
                    .to_owned(),
                None,
            ));
        }
        Ok(ServerResult::CustomResult(CustomResult::new(
            reply["result"].take(),
        )))
    }

    async fn handle_notification(
        &self,
        _: ClientNotification,
        _: NotificationContext<RoleServer>,
    ) -> Result<(), ErrorData> {
        Ok(())
    }

    fn get_info(&self) -> ServerConfig {
        self.info.clone()
    }
}

pub(super) fn serve(
    engine: Arc<Engine>,
    root: PathBuf,
    output: Output,
    mut reader: impl BufRead,
    first: Value,
) -> Result<(), String> {
    let mut info = handle(
        &engine,
        &root,
        json!({"jsonrpc":"2.0","id":0,"method":"initialize"}),
    )
    .ok_or("Missing MCP server info")?["result"]
        .clone();
    // The older subscription and Apps integrations remain part of the legacy session.
    info["capabilities"]["resources"]["subscribe"] = json!(false);
    let server = Server {
        engine,
        root,
        info: serde_json::from_value(info).map_err(|e| e.to_string())?,
        execution: Semaphore::new(1),
    };
    let pending: Pending = Arc::new((Mutex::new(BTreeSet::new()), Condvar::new()));
    let (tx, input) = mpsc::channel(MAX_PENDING + 1);
    let transport = Stdio {
        input,
        output: output.clone(),
        pending: pending.clone(),
    };
    let worker_pending = pending.clone();
    let worker = std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .map_err(|e| e.to_string())?;
        let result = runtime.block_on(async {
            match server.serve(transport).await {
                Ok(service) => service
                    .waiting()
                    .await
                    .map(|_| ())
                    .map_err(|e| e.to_string()),
                Err(ServerInitializeError::ConnectionClosed(_)) => Ok(()),
                Err(error) => Err(error.to_string()),
            }
        });
        if let Ok(mut registry) = worker_pending.0.lock() {
            registry.clear();
        }
        worker_pending.1.notify_all();
        result
    });
    let mut first = Some(first);
    let read_result = (|| {
        loop {
            let request = match first.take() {
                Some(request) => request,
                None => match read_request(&mut reader, &output)? {
                    Some(request) => request,
                    None => break,
                },
            };
            let id = request["id"].clone();
            let Ok(message) = serde_json::from_value::<JsonRpcMessage<_, _, _>>(request) else {
                write(
                    &rpc_error(id, -32602, "Invalid MCP request for this protocol"),
                    &output,
                )?;
                continue;
            };
            let key = id.to_string();
            if matches!(message, JsonRpcMessage::Request(_)) {
                let mut registry = pending
                    .0
                    .lock()
                    .map_err(|_| "MCP request registry unavailable")?;
                let error = if registry.contains(&key) {
                    Some(rpc_error(id.clone(), -32600, "Duplicate active request ID"))
                } else if registry.len() >= MAX_PENDING {
                    Some(rpc_error(
                        id.clone(),
                        -32000,
                        "Request queue is full (64 requests)",
                    ))
                } else {
                    registry.insert(key.clone());
                    None
                };
                drop(registry);
                if let Some(error) = error {
                    write(&error, &output)?;
                    continue;
                }
            }
            if let Err(error) = tx.try_send(message) {
                pending
                    .0
                    .lock()
                    .map_err(|_| "MCP request registry unavailable")?
                    .remove(&key);
                if matches!(error, mpsc::error::TrySendError::Closed(_)) {
                    break;
                }
                write(
                    &rpc_error(id, -32000, "Request queue is full (64 requests)"),
                    &output,
                )?;
            }
        }
        // A pipe can close immediately after its last request. Give that
        // request the same opportunity to finish as an interactive caller.
        let registry = pending
            .0
            .lock()
            .map_err(|_| "MCP request registry unavailable")?;
        let _ = pending
            .1
            .wait_timeout_while(registry, Duration::from_secs(60), |ids| !ids.is_empty());
        Ok::<(), String>(())
    })();
    drop(tx);
    let served = worker.join().map_err(|_| "MCP SDK worker stopped")?;
    read_result.and(served)
}
