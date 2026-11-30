//! Per-request cooperative cancellation and progress, isolated between threads.
use std::{
    cell::RefCell,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, MutexGuard, TryLockError,
    },
};
type Progress = Arc<dyn Fn(u64, Option<u64>, &str) + Send + Sync>;
type ProgressObserver = dyn Fn(Phase, Unit, u64, Option<u64>, &str);
#[derive(Clone)]
pub struct Context {
    pub cancelled: Arc<AtomicBool>,
    pub progress: Option<Progress>,
    pub scope: Option<std::path::PathBuf>,
}
thread_local! {static CURRENT:RefCell<Option<Context>>=const {RefCell::new(None)};}
thread_local! {static DEADLINE:RefCell<Option<std::time::Instant>>=const {RefCell::new(None)};}
thread_local! {static WORKSPACE:RefCell<Option<String>>=const {RefCell::new(None)};}
thread_local! {static PROGRESS_OBSERVER:RefCell<Option<Box<ProgressObserver>>>=const {RefCell::new(None)};}

/// Temporarily install a request-local value, restoring it even if nested work unwinds.
fn scoped<T, R>(slot: &RefCell<Option<T>>, value: T, run: impl FnOnce() -> R) -> R {
    struct Restore<'a, T>(&'a RefCell<Option<T>>, Option<T>);
    impl<T> Drop for Restore<'_, T> {
        fn drop(&mut self) {
            self.0.replace(self.1.take());
        }
    }
    let _restore = Restore(slot, slot.replace(Some(value)));
    run()
}

pub(crate) fn with_progress_observer<T>(
    observer: impl Fn(Phase, Unit, u64, Option<u64>, &str) + 'static,
    run: impl FnOnce() -> T,
) -> T {
    PROGRESS_OBSERVER.with(|slot| scoped(slot, Box::new(observer), run))
}
pub(crate) fn workspace() -> Option<String> {
    WORKSPACE.with(|w| w.borrow().clone())
}
/// Nested work inherits the original document identity, including work queued
/// before a provider or native bridge starts. File scope remains independent.
pub(crate) fn with_workspace<T>(identity: String, run: impl FnOnce() -> T) -> T {
    WORKSPACE.with(|slot| {
        let identity = slot.borrow().clone().unwrap_or(identity);
        scoped(slot, identity, run)
    })
}
/// A nested operation can shorten, but cannot extend, its caller's deadline.
pub fn with_deadline<T>(duration: std::time::Duration, run: impl FnOnce() -> T) -> T {
    let until = std::time::Instant::now() + duration;
    DEADLINE.with(|slot| {
        let next = slot.borrow().map_or(until, |t| t.min(until));
        scoped(slot, next, run)
    })
}
pub fn with_context<T>(context: Context, run: impl FnOnce() -> T) -> T {
    CURRENT.with(|slot| scoped(slot, context, run))
}
pub fn cancelled() -> bool {
    DEADLINE.with(|d| d.borrow().is_some_and(|t| std::time::Instant::now() >= t))
        || CURRENT.with(|c| {
            c.borrow()
                .as_ref()
                .is_some_and(|c| c.cancelled.load(Ordering::Relaxed))
        })
}
pub fn check() -> Result<(), String> {
    if cancelled() {
        Err("CANCELLED: request cancelled".into())
    } else {
        Ok(())
    }
}

/// Wait cooperatively so a queued request still observes cancellation and its deadline.
/// The caller owns the public error reported for a poisoned lock.
pub(crate) fn cancellable_lock<T, E: From<String>>(
    lock: &Mutex<T>,
    poisoned: impl FnOnce() -> E,
) -> Result<MutexGuard<'_, T>, E> {
    loop {
        check()?;
        match lock.try_lock() {
            Ok(guard) => return Ok(guard),
            Err(TryLockError::WouldBlock) => {
                std::thread::sleep(std::time::Duration::from_millis(25))
            }
            Err(TryLockError::Poisoned(_)) => return Err(poisoned()),
        }
    }
}

pub fn progress(value: u64, total: Option<u64>, message: &str) {
    report(Phase::Validating, Unit::Items, value, total, message);
}

pub(crate) fn report(phase: Phase, unit: Unit, value: u64, total: Option<u64>, message: &str) {
    PROGRESS_OBSERVER.with(|slot| {
        if let Some(observer) = slot.borrow().as_ref() {
            observer(phase, unit, value, total, message);
        }
    });
    CURRENT.with(|c| {
        if let Some(p) = c.borrow().as_ref().and_then(|c| c.progress.as_ref()) {
            p(value, total, message)
        }
    })
}

pub fn scope() -> Option<std::path::PathBuf> {
    CURRENT.with(|c| c.borrow().as_ref().and_then(|c| c.scope.clone()))
}
pub fn with_scope<T>(scope: std::path::PathBuf, run: impl FnOnce() -> T) -> T {
    let mut context = CURRENT.with(|c| c.borrow().clone()).unwrap_or(Context {
        cancelled: Arc::new(AtomicBool::new(false)),
        progress: None,
        scope: None,
    });
    context.scope = Some(scope);
    with_context(context, run)
}

/// Reuse a request/job cancellation flag for a nested assistant tool loop.
pub fn cancellation_flag() -> Option<Arc<AtomicBool>> {
    CURRENT.with(|c| c.borrow().as_ref().map(|c| c.cancelled.clone()))
}

pub fn current_context() -> Option<Context> {
    CURRENT.with(|c| c.borrow().clone())
}

/// Canonical directory scopes compose by intersection, never by widening a
/// nested capability. Both callers canonicalize roots when granting access.
pub fn intersect_scopes(
    outer: Option<std::path::PathBuf>,
    inner: Option<std::path::PathBuf>,
) -> Result<Option<std::path::PathBuf>, String> {
    match (outer, inner) {
        (Some(a), Some(b)) if a.starts_with(&b) => Ok(Some(a)),
        (Some(a), Some(b)) if b.starts_with(&a) => Ok(Some(b)),
        (Some(_), Some(_)) => Err("SI file root is outside the current MCP scope".into()),
        (a, b) => Ok(a.or(b)),
    }
}

// File replacement is irreversible. Track it independently of cancellation so
// a late request cannot turn an already replaced output into a false failure.
thread_local! {static FILE_COMMIT:RefCell<Option<std::rc::Rc<std::cell::Cell<bool>>>>=const {RefCell::new(None)};}
pub struct CommitGuard {
    flag: std::rc::Rc<std::cell::Cell<bool>>,
    previous: Option<std::rc::Rc<std::cell::Cell<bool>>>,
}
impl CommitGuard {
    pub fn committed(&self) -> bool {
        self.flag.get()
    }
}
impl Drop for CommitGuard {
    fn drop(&mut self) {
        FILE_COMMIT.with(|c| *c.borrow_mut() = self.previous.take());
    }
}
pub fn track_file_commit() -> CommitGuard {
    let flag = std::rc::Rc::new(std::cell::Cell::new(false));
    let previous = FILE_COMMIT.with(|c| c.replace(Some(flag.clone())));
    CommitGuard { flag, previous }
}
pub fn file_committed() {
    FILE_COMMIT.with(|c| {
        if let Some(flag) = c.borrow().as_ref() {
            flag.set(true);
        }
    });
    report(
        Phase::Committing,
        Unit::Items,
        1,
        Some(1),
        "Committed external file",
    );
}

#[derive(Clone, Copy, serde::Serialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Queued,
    Validating,
    Reading,
    Converting,
    Computing,
    Indexing,
    Staging,
    Committing,
    Completed,
    Cancelled,
    Failed,
}
#[derive(Clone, Copy, serde::Serialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Unit {
    Bytes,
    Items,
    Pages,
    Rows,
    Steps,
}

#[derive(Clone, Copy, serde::Serialize, schemars::JsonSchema)]
pub struct ProgressEvent {
    pub phase: Phase,
    pub completed: u64,
    pub total: Option<u64>,
    pub unit: Unit,
    pub sequence: u64,
}

#[derive(serde::Serialize, serde::Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CommitKind {
    ExternalFile,
    Workspace,
}

#[derive(serde::Serialize, serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct CommitReceipt {
    pub operation_id: String,
    pub kind: CommitKind,
    pub store_id: String,
    pub revision_before: String,
    pub revision_after: String,
    pub committed: bool,
    pub cancel_requested: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_scope_restores_noncopy_values_on_unwind() {
        let slot = RefCell::new(Some(String::from("original")));
        scoped(&slot, "outer".into(), || {
            let failure = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                scoped(&slot, "inner".into(), || {
                    assert_eq!(slot.borrow().as_deref(), Some("inner"));
                    panic!("abort inner request");
                })
            }));
            assert!(failure.is_err());
            assert_eq!(slot.borrow().as_deref(), Some("outer"));
        });
        assert_eq!(slot.into_inner().as_deref(), Some("original"));
    }
}
