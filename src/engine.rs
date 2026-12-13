//! One typed domain engine, reused by desktop IPC, CLI, local HTTP and MCP.
use crate::{
    analysis::{self, Parameters, Pattern},
    coordinates,
    import::{self, Mapping, RawTable},
    model::*,
    project::{self, Group, ImportRecipe, Project, SavedView, SceneState, WorkspaceSettings},
    store::LOCATION_KIND_SQL,
    terrain::TerrainCatalog,
    wmts::{Capabilities, MapConfig, TileService},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum TerrainVerticalDatum {
    #[default]
    UnresolvedMsl,
    Egm96,
    Ellipsoid,
}

#[derive(Clone, Debug, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(default)]
pub struct Preferences {
    #[schemars(with = "crate::api::Theme")]
    pub theme: String,
    /// Local interface style, independent of a document’s presentation.
    pub liquid_glass: bool,
    pub ai_toolbar_si: bool,
    #[schemars(with = "crate::api::CoordinateDisplay")]
    pub coordinates: String,
    #[schemars(with = "crate::api::DateFormat")]
    pub date_format: String,
    #[schemars(with = "crate::api::TimeFormat")]
    pub time_format: String,
    /// Streets is the built-in OpenFreeMap Positron map. Older projects retain
    /// their explicit WMTS presentation until the user changes their basemap.
    #[serde(default)]
    pub basemap: crate::basemap::Basemap,
    /// Show the offline reference background independently of online imagery.
    pub reference_visible: bool,
    pub map: MapConfig,
    /// None preserves the legacy single-map setting. Some([]) explicitly disables the stack.
    pub map_layers: Option<Vec<crate::map_layers::MapLayer>>,
    pub terrain_path: Option<PathBuf>,
    /// Missing in older preferences means retain their previous terrain choice.
    #[serde(default)]
    pub terrain_builtin: bool,
    pub terrain_exaggeration: f32,
    #[serde(default)]
    pub terrain_vertical_datum: TerrainVerticalDatum,
    pub auto_save_unsaved: bool,
}
impl Default for Preferences {
    fn default() -> Self {
        Self {
            theme: "system".into(),
            liquid_glass: false,
            ai_toolbar_si: false,
            coordinates: "dd".into(),
            date_format: "system".into(),
            time_format: "system".into(),
            basemap: crate::basemap::Basemap::Streets,
            reference_visible: true,
            map: MapConfig::default(),
            map_layers: Some(Vec::new()),
            terrain_path: None,
            terrain_builtin: true,
            terrain_exaggeration: 1.,
            terrain_vertical_datum: TerrainVerticalDatum::Egm96,
            auto_save_unsaved: true,
        }
    }
}
impl Preferences {
    pub fn validate(&self) -> Result<(), String> {
        use crate::api::{CoordinateDisplay, DateFormat, Theme, TimeFormat};
        fn valid_choice<T: serde::de::DeserializeOwned>(value: &str) -> bool {
            T::deserialize(serde::de::value::StrDeserializer::<serde::de::value::Error>::new(value))
                .is_ok()
        }
        if !valid_choice::<Theme>(&self.theme)
            || !valid_choice::<CoordinateDisplay>(&self.coordinates)
            || !valid_choice::<DateFormat>(&self.date_format)
            || !valid_choice::<TimeFormat>(&self.time_format)
            || !self.terrain_exaggeration.is_finite()
            || !(0.1..=20.).contains(&self.terrain_exaggeration)
        {
            return Err("Invalid preferences".into());
        }
        if let Some(layers) = &self.map_layers {
            crate::map_layers::validate(layers)?;
        }
        if self.terrain_builtin
            && (self.terrain_path.is_some()
                || !matches!(self.terrain_vertical_datum, TerrainVerticalDatum::Egm96))
        {
            return Err(
                "Bundled Balanced terrain requires its EGM96 datum and no external terrain path"
                    .into(),
            );
        }
        if !self.map.url.is_empty() {
            crate::wmts::capability_url(&self.map.url)?;
        }
        Ok(())
    }
}
struct History {
    before: Project,
    after: Project,
    before_preferences: Preferences,
    after_preferences: Preferences,
    seq: i64,
    store_id: String,
    replacement: Option<crate::store::DataStore>,
    replacement_source: Option<PathBuf>,
}
/// One short-lived canvas pick rollback, never serialized or exposed as IDs.
struct PickRestore {
    revision: u64,
    workspace: String,
    selection_version: u64,
    data_version: u64,
    expires: std::time::Instant,
    selected: project::EventIds,
}
struct State {
    project: Project,
    store: crate::store::DataStore,
    revision: u64,
    undo: Vec<History>,
    redo: Vec<History>,
    pending: Vec<crate::stream_import::PendingImport>,
    preferences: Preferences,
    previous_store: Option<crate::store::DataStore>,
    pick_restore: Option<PickRestore>,
}
impl State {
    /// Reject over-budget results before allocating IDs or rewriting SQLite membership.
    fn select_table(
        &mut self,
        table: &str,
        range: Option<(u64, u64)>,
        mode: &str,
    ) -> Result<Value, String> {
        let span = self.store.selection_span(table, range)?;
        let count = span.1 + 1 - span.0;
        let capacity = selection_capacity(&self.project);
        let current = self.project.selected.len();
        let max_matches = match mode {
            "replace" | "add" => capacity,
            "toggle" => capacity + current,
            "subtract" => usize::MAX,
            _ => return Err("Unknown selection mode".into()),
        };
        if count > max_matches {
            return Err(CONTEXT_LIMIT.into());
        }
        // Only pay for an overlap count when it can change the admission decision.
        if matches!(mode, "add" | "toggle") && current + count > capacity {
            let shared = self.store.selection_overlap(table, span)?;
            let removed = if mode == "toggle" { 2 * shared } else { shared };
            if current + count - removed > capacity {
                return Err(CONTEXT_LIMIT.into());
            }
        }
        if mode == "replace" {
            self.project.selected = Default::default();
        }
        let selected = Arc::make_mut(&mut self.project.selected);
        self.store.visit_ids(table, span, |id| match mode {
            "subtract" => {
                selected.remove(&id);
            }
            "toggle" if selected.remove(&id) => {}
            _ => {
                selected.insert(id);
            }
        })?;
        self.pick_restore = None;
        Ok(json!({"selected":selected.len()}))
    }

    fn sync_selection(&mut self) -> Result<(), String> {
        self.store.sync_selection(&self.project.selected)
    }
}

mod analytics;
mod assist;
mod charts;
mod desktop;
mod view_host;
pub use view_host::{
    HardwareAcceleration, NativeRecordingBackend, NativeRecordingHost, NativeRecordingHostProvider,
    NativeViewBackend, NativeViewHost,
};
mod fields;
mod imports;
mod patterns;
mod recovery;
mod scenarios;
mod view_identity;
mod view_snapshot;
pub use view_identity::CanonicalViewIdentity;
#[cfg(test)]
#[path = "engine/read_snapshot_tests.rs"]
mod read_snapshot_tests;
mod workspace;

// FIFO, bounded to the last 128 cacheable operations. A retry does not consume a slot.
type RetryCache = std::collections::VecDeque<(String, String, Value)>;
type Observer = Arc<dyn Fn(Value) + Send + Sync>;
struct DesktopReply {
    command: String,
    arguments: Value,
    sender: std::sync::mpsc::SyncSender<Result<Value, String>>,
}
#[derive(Clone)]
pub struct Engine {
    resource_epoch: Arc<std::sync::atomic::AtomicU64>,
    revision_counter: Arc<std::sync::atomic::AtomicU64>,
    document_epoch: Arc<std::sync::atomic::AtomicU64>,
    lifecycle: Arc<recovery::Lifecycle>,
    pub assistant: Arc<crate::si::Assistant>,
    pub mcp_client: Arc<crate::mcp_client::Client>,
    #[cfg(feature = "experimental-browser-webmcp")]
    pub browser: Arc<crate::webmcp::Browser>,
    pub(crate) jobs: crate::jobs::Jobs,
    observer: Arc<Mutex<Option<Observer>>>,
    captures: Arc<Mutex<BTreeMap<String, DesktopReply>>>,
    native_view_host: Arc<Mutex<Option<NativeViewHost>>>,
    native_recording_host_provider: Arc<Mutex<Option<NativeRecordingHostProvider>>>,
    state: Arc<Mutex<State>>,
    operation: Arc<Mutex<()>>,
    analytics_worker: Arc<Mutex<()>>,
    pattern_cache: Arc<Mutex<BTreeMap<String, patterns::CachedScan>>>,
    retries: Arc<Mutex<RetryCache>>,
    terrain: Arc<Mutex<Option<TerrainCatalog>>>,
    pub maps: Arc<TileService>,
    capabilities: Arc<Mutex<BTreeMap<String, Arc<Capabilities>>>>,
    pub data_dir: PathBuf,
    terrain_scope: Option<PathBuf>,
    gis_cache: Arc<Mutex<BTreeMap<String, Arc<Vec<crate::gis::Feature>>>>>,
}
/// Scene-option patches change only supplied fields; null restores the default presentation.
fn patch_scene_option<T>(current: &mut Option<T>, patch: &Value) -> Result<(), String>
where
    T: Default + Clone + Serialize + serde::de::DeserializeOwned,
{
    if patch.is_null() {
        *current = None;
    } else {
        let mut merged =
            serde_json::to_value(current.clone().unwrap_or_default()).map_err(|e| e.to_string())?;
        for (key, value) in patch.as_object().expect("validated scene option object") {
            merged[key] = value.clone();
        }
        *current = Some(serde_json::from_value(merged).map_err(|e| e.to_string())?);
    }
    Ok(())
}
fn arg<T: serde::de::DeserializeOwned>(v: &Value, name: &str) -> Result<T, String> {
    serde_json::from_value(
        v.get(name)
            .cloned()
            .ok_or_else(|| format!("Missing {name}"))?,
    )
    .map_err(|e| format!("Invalid {name}: {e}"))
}
fn within(path: &Path, root: &Path) -> bool {
    root.canonicalize()
        .ok()
        .is_some_and(|root| path.starts_with(root))
}
fn read_preferences(dir: &Path) -> Preferences {
    let Some(value) = std::fs::read(dir.join("preferences.json"))
        .ok()
        .filter(|b| b.len() < 1024 * 1024)
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
    else {
        return Preferences::default();
    };
    let legacy = value.get("basemap").is_none();
    let mut prefs: Preferences = serde_json::from_value(value).unwrap_or_default();
    // Upgrade the former out-of-box single NASA reference, not custom sources
    // or explicitly saved projects. Existing user server libraries stay intact.
    let old_default = prefs.map.url == MapConfig::nasa().url
        && prefs.map.layer == "BlueMarble_ShadedRelief"
        && prefs.map.enabled
        && prefs.map_layers.is_none();
    if legacy && old_default {
        prefs.basemap = crate::basemap::Basemap::Streets;
        prefs.map.enabled = false;
        prefs.map_layers = Some(Vec::new());
    }
    prefs
}

fn preview_text(value: &str) -> String {
    let mut end = value.len().min(256);
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end].into()
}
fn preview_event(mut event: Event) -> Value {
    event.attrs.clear();
    event.entity = preview_text(&event.entity);
    event.category = preview_text(&event.category);
    event.label = preview_text(&event.label);
    event.related_to = preview_text(&event.related_to);
    event.note = preview_text(&event.note);
    crate::store::event_json(&event)
}
const CONTEXT_BYTES: usize = 64 * 1024 * 1024;
const ID_BYTES: usize = 32;
const CONTEXT_LIMIT: &str = "RESOURCE_LIMIT: workspace selection/saved context exceeds 64 MiB budget; narrow selections or remove saved context";

fn saved_context_cost(project: &Project) -> usize {
    let ids = project
        .views
        .iter()
        .map(|v| v.selected.len())
        .sum::<usize>()
        + project.groups.iter().map(|g| g.ids.len()).sum::<usize>();
    let texts = serde_json::to_string(&project.filter)
        .map(|v| v.len())
        .unwrap_or(0)
        + project
            .views
            .iter()
            .map(|v| {
                v.name.len()
                    + serde_json::to_string(&v.filter)
                        .map(|v| v.len())
                        .unwrap_or(0)
            })
            .sum::<usize>()
        + project.groups.iter().map(|g| g.name.len()).sum::<usize>();
    ids.saturating_mul(ID_BYTES)
        + texts
        + serde_json::to_string(&project.field_roles)
            .map(|v| v.len())
            .unwrap_or(0)
}
fn context_cost(project: &Project) -> usize {
    saved_context_cost(project) + project.selected.len() * ID_BYTES
}

fn selection_capacity(project: &Project) -> usize {
    CONTEXT_BYTES.saturating_sub(saved_context_cost(project)) / ID_BYTES
}

fn validate_context_budget(project: &Project) -> Result<(), String> {
    if context_cost(project) > CONTEXT_BYTES {
        return Err(CONTEXT_LIMIT.into());
    }
    Ok(())
}
fn forget_redo(state: &mut State) {
    for old in state.redo.drain(..) {
        if old.store_id == state.store.identity() {
            let _ = state.store.prune_history(old.seq);
        }
    }
}
fn trim_history(state: &mut State) {
    while state.undo.len() > 32
        || state.undo.len() > 1
            && state
                .undo
                .iter()
                .map(|h| context_cost(&h.before) + context_cost(&h.after))
                .sum::<usize>()
                > 128 * 1024 * 1024
    {
        let old = state.undo.remove(0);
        if old.store_id == state.store.identity() {
            let _ = state.store.prune_history(old.seq);
        }
    }
}
fn undoable(command: &str) -> bool {
    crate::command::Command::parse(command).is_some_and(|c| c.effects().undoable)
}
fn transactional(command: &str) -> bool {
    crate::command::Command::parse(command).is_some_and(|c| c.effects().transactional)
}
fn timeline_gis_range(s: &State, has_events: bool) -> Result<Option<(f64, f64)>, String> {
    let mut bounds = s
        .project
        .gis_layers
        .iter()
        .filter(|layer| layer.enabled)
        .filter_map(|layer| layer.time_bounds);
    let Some([mut lo, mut hi]) = bounds.next() else {
        return Ok(None);
    };
    for [start, end] in bounds {
        lo = lo.min(start);
        hi = hi.max(end);
    }
    if has_events {
        let (start, end) = s.store.time_bounds()?;
        lo = lo.min(start);
        hi = hi.max(end);
    }
    Ok(Some((lo, if hi > lo { hi } else { lo + 1. })))
}
fn viewport_bounds(args: &Value) -> Result<Option<GeoBounds>, String> {
    if let Some(bounds) = args.get("bounds") {
        let bbox: [f64; 4] = serde_json::from_value(bounds.clone()).map_err(|e| e.to_string())?;
        let bounds = GeoBounds::from(bbox);
        if !bounds.valid() {
            return Err("Invalid geographic filter".into());
        }
        Ok(Some(bounds))
    } else {
        Ok(None)
    }
}
fn query_filter(p: &Project, args: &Value, default: bool) -> Result<Filter, String> {
    let mut f: Filter = if let Some(f) = args.get("filter") {
        serde_json::from_value(f.clone()).map_err(|e| e.to_string())?
    } else if args["apply_filter"].as_bool().unwrap_or(default) {
        p.filter.clone()
    } else {
        Filter::default()
    };
    crate::project::validate_filter(&f)?;
    if args["selected_only"].as_bool().unwrap_or(false) {
        f.selected_only = true
    }
    Ok(f)
}
impl Engine {
    fn validate_pick_restore(&self, s: &State, revision: u64) -> Result<(), String> {
        let pick = s
            .pick_restore
            .as_ref()
            .ok_or("CONFLICT: canvas pick expired or superseded")?;
        if pick.revision != revision
            || pick.selection_version != s.store.selection_version()
            || pick.data_version != s.store.query_stamp(true).0
            || pick.workspace != self.workspace_identity_locked(s)
            || pick.expires <= std::time::Instant::now()
        {
            return Err("CONFLICT: canvas pick expired or superseded".into());
        }
        Ok(())
    }
    pub fn new(project: Project, data_dir: PathBuf) -> Result<Self, String> {
        Self::new_with_terrain_scope(project, data_dir, None)
    }
    pub fn new_with_terrain_scope(
        mut project: Project,
        data_dir: PathBuf,
        root: Option<&Path>,
    ) -> Result<Self, String> {
        let root = root
            .map(Path::canonicalize)
            .transpose()
            .map_err(|e| e.to_string())?;
        let root = crate::operation::intersect_scopes(crate::operation::scope(), root)?;
        let root = root.as_deref();
        project.validate()?;
        validate_context_budget(&project)?;
        std::fs::create_dir_all(&data_dir).map_err(|e| e.to_string())?;
        let mut store = crate::store::DataStore::new(&data_dir)?;
        store.load_events(std::mem::take(&mut project.dataset.events))?;
        store.write_selection(&project.selected)?;
        let profile = read_preferences(&data_dir);
        let mut preferences = project
            .workspace
            .as_ref()
            .map(|w| w.preferences.clone())
            .unwrap_or_else(|| profile.clone());
        preferences.auto_save_unsaved = profile.auto_save_unsaved;
        preferences.liquid_glass = profile.liquid_glass;
        workspace::validate_resources(&project, &data_dir, root)?;
        let (terrain, _) = workspace::prepare_terrain(&project, &mut preferences, root);
        Ok(Self {
            revision_counter: Arc::new(std::sync::atomic::AtomicU64::new(1)),
            document_epoch: Arc::new(std::sync::atomic::AtomicU64::new(1)),
            lifecycle: Arc::new(recovery::Lifecycle::new()?),
            assistant: Arc::new(crate::si::Assistant::for_profile(&data_dir)),
            mcp_client: Arc::new(crate::mcp_client::Client::default()),
            #[cfg(feature = "experimental-browser-webmcp")]
            browser: Arc::new(crate::webmcp::Browser::default()),
            jobs: Arc::new(Mutex::new(BTreeMap::new())),
            resource_epoch: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            observer: Arc::new(Mutex::new(None)),
            captures: Arc::new(Mutex::new(BTreeMap::new())),
            native_view_host: Arc::new(Mutex::new(None)),
            native_recording_host_provider: Arc::new(Mutex::new(None)),
            state: Arc::new(Mutex::new(State {
                project,
                store,
                revision: 1,
                undo: vec![],
                redo: vec![],
                pending: vec![],
                preferences,
                previous_store: None,
                pick_restore: None,
            })),
            operation: Arc::new(Mutex::new(())),
            analytics_worker: Arc::new(Mutex::new(())),
            pattern_cache: Arc::new(Mutex::new(BTreeMap::new())),
            retries: Default::default(),
            terrain: Arc::new(Mutex::new(terrain)),
            maps: Arc::new(TileService::new(data_dir.join("wmts-cache"))?),
            capabilities: Arc::new(Mutex::new(BTreeMap::new())),
            data_dir,
            terrain_scope: root.map(Path::to_path_buf),
            gis_cache: Arc::new(Mutex::new(BTreeMap::new())),
        })
    }
    /// Compatibility materialization for small callers; agent queries never use this path.
    pub fn project(&self) -> Result<Project, String> {
        let s = self.state.lock().map_err(|_| "Workspace unavailable")?;
        if s.store.count()? > MAX_EVENTS {
            return Err("Use paginated query or save for disk-backed workspaces".into());
        }
        s.store.materialize(s.project.clone())
    }
    pub fn set_observer(&self, observer: Observer) -> Result<(), String> {
        *self.observer.lock().map_err(|_| "Observer unavailable")? = Some(observer);
        Ok(())
    }
    /// Cheap change token for MCP subscriptions; never acquires the workspace gate.
    fn refresh_wmts_capabilities(&self, url: &str) -> Result<Arc<Capabilities>, String> {
        let generation = self.maps.cache_generation();
        let key = self.maps.metadata_key(url)?;
        let (capabilities, cacheable) = self.maps.capabilities_for_cache(url)?;
        let capabilities = Arc::new(capabilities);
        if cacheable {
            let mut cached = self
                .capabilities
                .lock()
                .map_err(|_| "Map metadata unavailable")?;
            if generation == self.maps.cache_generation() {
                cached.insert(key, capabilities.clone());
            }
        }
        Ok(capabilities)
    }

    pub fn resource_version(&self) -> Value {
        let jobs = self
            .jobs
            .lock()
            .map(|jobs| {
                jobs.iter()
                    .map(|(id, j)| json!([id, j.status, j.progress.completed, j.progress.sequence]))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        json!([
            self.revision_counter
                .load(std::sync::atomic::Ordering::Acquire),
            self.document_epoch
                .load(std::sync::atomic::Ordering::Acquire),
            self.resource_epoch
                .load(std::sync::atomic::Ordering::Acquire),
            jobs
        ])
    }
    pub fn clear_observer(&self) {
        if let Ok(mut observer) = self.observer.lock() {
            *observer = None;
        }
    }
    fn notify(&self, value: Value) {
        if value["kind"] == "changed" {
            self.resource_epoch
                .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        }
        if let Ok(observer) = self.observer.lock() {
            if let Some(observer) = observer.as_ref() {
                observer(value)
            }
        }
    }

    fn cached_retry(&self, key: Option<&str>, fingerprint: &str) -> Result<Option<Value>, String> {
        let Some(key) = key else { return Ok(None) };
        let retries = self.retries.lock().map_err(|_| "Retry cache unavailable")?;
        match retries.iter().find(|(k, _, _)| k == key) {
            None => Ok(None),
            Some((_, original, result)) if original == fingerprint => Ok(Some(result.clone())),
            Some(_) => {
                Err("CONFLICT: idempotency key was already used with different arguments".into())
            }
        }
    }

    pub fn invoke_typed(
        &self,
        command: crate::command::Command,
        args: Value,
    ) -> Result<Value, crate::error::EngineError> {
        self.invoke(command.as_str(), args).map_err(Into::into)
    }
    pub fn invoke(&self, command: &str, args: Value) -> Result<Value, String> {
        if let Some(expected) = args["expected_workspace"].as_str().map(str::to_owned) {
            if crate::operation::workspace().is_some_and(|outer| outer != expected) {
                return Err("CONFLICT: workspace identity differs from the active request".into());
            }
            crate::operation::with_workspace(expected, || self.invoke_inner(command, args))
        } else if crate::command::canonical_name(command) == "analytics_run"
            && crate::operation::workspace().is_none()
        {
            let workspace = self.workspace_identity()?;
            crate::operation::with_workspace(workspace, || self.invoke_inner(command, args))
        } else {
            self.invoke_inner(command, args)
        }
    }
    fn invoke_inner(&self, command: &str, mut args: Value) -> Result<Value, String> {
        let command = crate::command::canonical_name(command);
        if command == "job_start" {
            if let Some(name) = args["command"].as_str() {
                args["command"] = json!(crate::command::canonical_name(name));
            }
        }
        crate::schema::validate_typed(command, &args)
            .map_err(crate::error::EngineError::into_legacy)?;
        self.check_workspace()?;
        if let Some(root) = crate::operation::scope() {
            crate::mcp::scope_arguments(command, &mut args, &root)?;
        }
        crate::operation::check()?;
        let identity = crate::command::Command::parse(command).ok_or("Unknown command")?;
        if matches!(command, "assist_status" | "assist_explain" | "assist_tags") {
            let workspace = crate::operation::workspace()
                .map(Ok)
                .unwrap_or_else(|| self.workspace_identity())?;
            return crate::operation::with_workspace(workspace, || {
                crate::operation::with_deadline(std::time::Duration::from_secs(300), || {
                    self.assistant.assist_invoke(self, command, args)
                })
            });
        }
        if command == "pattern_scan" {
            return crate::operation::with_deadline(std::time::Duration::from_secs(300), || {
                self.pattern_scan(args)
            });
        }
        if command == "chart_data" {
            return crate::operation::with_deadline(std::time::Duration::from_secs(300), || {
                self.chart_invoke(args)
            });
        }
        if command == "field_profile" {
            return crate::operation::with_deadline(std::time::Duration::from_secs(300), || {
                self.field_profile(args)
            });
        }
        if command.starts_with("analytics_") {
            return crate::operation::with_deadline(std::time::Duration::from_secs(300), || {
                let result = self.analytics_invoke(command, args);
                if result.is_err() {
                    crate::operation::check()?;
                }
                result
            });
        }
        #[cfg(feature = "experimental-browser-webmcp")]
        if command.starts_with("webmcp_") {
            return self.browser.invoke(&self.mcp_client, command, &args);
        }
        if command.starts_with("client_") {
            let started = std::time::Instant::now();
            let result = self.mcp_client.invoke(command, args);
            crate::diagnostics::record(
                &self.data_dir,
                command,
                self.revision_counter
                    .load(std::sync::atomic::Ordering::Acquire),
                started.elapsed(),
                result.is_ok(),
            );
            return result;
        }
        // Resource requests and pure analysis do not hold the workspace operation
        // gate during network, native TLS, terrain decoding or CPU work.
        if identity.effects().detached {
            let started = std::time::Instant::now();
            let result = self.invoke_raw(command, args).and_then(|value| {
                crate::operation::check()?;
                Ok(value)
            });
            let revision = self
                .revision_counter
                .load(std::sync::atomic::Ordering::Acquire);
            if result.is_ok() && matches!(command, "analytics_run" | "analytics_remove") {
                self.resource_epoch
                    .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
            }
            crate::diagnostics::record(
                &self.data_dir,
                command,
                revision,
                started.elapsed(),
                result.is_ok(),
            );
            return result;
        }
        if matches!(command, "analysis_prepare" | "analysis_execute") {
            return crate::analysis_assist::invoke(self, command, args);
        }
        if command.starts_with("si_") || command == "present_result" {
            return self.assistant.invoke(self, command, args);
        }
        if matches!(
            command,
            "view_capture"
                | "view_status"
                | "view_reset"
                | "view_navigate"
                | "view_recording"
                | "view_profile"
                | "view_wait"
                | "view_playback"
                | "view_scenario"
                | "assist_ui"
        ) {
            if command == "view_scenario" {
                return self
                    .scenario_request(args)
                    .map_err(crate::error::EngineError::into_legacy);
            }
            let started = std::time::Instant::now();
            let result = self.desktop_request(command, args);
            crate::diagnostics::record(
                &self.data_dir,
                command,
                self.revision_counter
                    .load(std::sync::atomic::Ordering::Acquire),
                started.elapsed(),
                result.is_ok(),
            );
            return result;
        }
        if command.starts_with("job_") {
            return crate::jobs::invoke(self, command, args);
        }
        if command == "view_response" {
            return self.desktop_response(args);
        }
        let fingerprint = format!("{command}:{}", args);
        let key = args["idempotency_key"].as_str().map(str::to_owned);
        if let Some(result) = self.cached_retry(key.as_deref(), &fingerprint)? {
            return Ok(result);
        }
        if command == "select_query"
            && (args.get("pattern_scan_id").is_some() != args.get("pattern_finding_id").is_some())
        {
            return Err("INVALID_ARGUMENT: pattern_scan_id and pattern_finding_id must be supplied together".into());
        }
        if command == "select_query"
            && (args.get("config").is_some() || args.get("pattern_scan_id").is_some())
        {
            if [
                "table_range",
                "display_cells",
                "display_cell",
                "filter",
                "source",
                "apply_filter",
                "entity",
                "bin",
                "selected_only",
            ]
            .iter()
            .any(|key| args.get(key).is_some())
            {
                return Err("INVALID_ARGUMENT: chart selection cannot be combined with another selection scope".into());
            }
            let (ids, revision) =
                crate::operation::with_deadline(std::time::Duration::from_secs(300), || {
                    if args.get("pattern_scan_id").is_some() {
                        if args.get("config").is_some() || args.get("chart_marks").is_some() {
                            return Err(
                                "INVALID_ARGUMENT: choose chart or pattern evidence selection"
                                    .into(),
                            );
                        }
                        self.pattern_members(&args)
                    } else {
                        self.chart_members(&args)
                    }
                })?;
            args["_chart_ids"] = json!(ids.iter().map(u64::to_string).collect::<Vec<_>>());
            args["expected_revision"] = json!(revision);
        }
        let _gate = crate::operation::cancellable_lock(&self.operation, || {
            "Workspace unavailable".to_owned()
        })?;
        crate::operation::check()?;
        self.check_workspace()?;
        crate::operation::report(
            crate::operation::Phase::Validating,
            crate::operation::Unit::Items,
            0,
            None,
            "Running",
        );
        let started = std::time::Instant::now();
        let mutation = crate::schema::is_mutation(command, &args);
        // Another invocation may have completed while this one waited for the gate.
        if let Some(result) = self.cached_retry(key.as_deref(), &fingerprint)? {
            return Ok(result);
        }
        let (revision, before, prefs) = {
            let mut s = self.state.lock().map_err(|_| "Workspace unavailable")?;
            self.check_workspace_locked(&s)?;
            if s.pick_restore.as_ref().is_some_and(|pick| {
                pick.expires <= std::time::Instant::now()
                    || pick.workspace != self.workspace_identity_locked(&s)
            }) {
                s.pick_restore = None;
            }
            // Reject stale receipts before a SQL savepoint is opened, so an
            // old double-click cannot invalidate the newest pick's data stamp.
            if command == "selection_restore" {
                self.validate_pick_restore(&s, arg(&args, "pick_revision")?)?;
            }
            (
                s.revision,
                if mutation {
                    s.project.clone()
                } else {
                    Project::new(Dataset::default())
                },
                s.preferences.clone(),
            )
        };
        if let Some(expected) = args["expected_revision"].as_u64() {
            if expected != revision {
                return Err(format!(
                    "CONFLICT: expected revision {expected}, current revision {revision}"
                ));
            }
        }
        let dry = args["dry_run"].as_bool().unwrap_or(false);
        if let Some(a) = args.as_object_mut() {
            a.remove("dry_run");
            a.remove("expected_revision");
            a.remove("expected_workspace");
            a.remove("idempotency_key");
        }
        if dry
            && (!transactional(command)
                || matches!(command, "selection_pick" | "selection_restore"))
        {
            return Ok(
                json!({"dry_run":true,"executed":false,"revision":revision,"command":command,"plan":args,"note":"External I/O, import, history and terrain operations are planned without execution."}),
            );
        }
        let in_transaction = mutation && transactional(command);
        let seq = if in_transaction {
            let s = self.state.lock().map_err(|_| "Workspace unavailable")?;
            s.store
                .connection
                .execute_batch("SAVEPOINT operation")
                .map_err(|e| e.to_string())?;
            // Keep rollback for every transaction. Only persistent undo entries need row journaling.
            match (undoable(command) && !dry)
                .then(|| s.store.begin_history())
                .transpose()
            {
                Ok(seq) => seq,
                Err(e) => {
                    let _ = s
                        .store
                        .connection
                        .execute_batch("ROLLBACK TO operation; RELEASE operation");
                    return Err(e);
                }
            }
        } else {
            None
        };
        let file_commit = (mutation
            && matches!(
                command,
                "save"
                    | "export"
                    | "import_rejections_export"
                    | "preferences"
                    | "terrain_load"
                    | "terrain_unload"
            ))
        .then(crate::operation::track_file_commit);
        let lifecycle_path = args["path"].as_str().map(str::to_owned);
        let previous_source = if mutation && !in_transaction {
            self.workspace_source()?
        } else {
            None
        };
        let new_document = matches!(command, "demo" | "demo_open" | "aggregate_apply")
            || command == "import_commit" && !args["append"].as_bool().unwrap_or(false);
        let result = self.invoke_raw(command, args).and_then(|v| {
            // Open checks cancellation before publishing the store and its
            // terrain together. After that point the new document is live.
            if command != "open" && !file_commit.as_ref().is_some_and(|guard| guard.committed()) {
                crate::operation::check()?;
            }
            Ok(v)
        });
        if command == "import_commit"
            && result
                .as_ref()
                .is_ok_and(|value| value["needs_review"] == true)
        {
            // The import ticket remains available and the staged rows were discarded.
            return result.and_then(|mut value| {
                value["revision"] = json!(revision);
                value["workspace_id"] = json!(self.workspace_identity()?);
                Ok(value)
            });
        }
        let mut s = self.state.lock().map_err(|_| "Workspace unavailable")?;
        let result = result.and_then(|value| {
            if mutation && command != "open" {
                validate_context_budget(&s.project)?;
            }
            if in_transaction {
                if let Some(seq) = seq {
                    s.store.end_history(seq)?;
                }
                s.sync_selection()?;
                crate::operation::check()?;
                s.store
                    .connection
                    .execute_batch(if dry {
                        "ROLLBACK TO operation; RELEASE operation"
                    } else {
                        "RELEASE operation"
                    })
                    .map_err(|e| e.to_string())?;
            }
            Ok(value)
        });
        let mut result = match result {
            Ok(mut value) => {
                if in_transaction {
                    if dry {
                        s.project = before;
                        s.preferences = prefs;
                        s.sync_selection()?;
                        s.store.changed()?;
                        if let Some(v) = value.as_object_mut() {
                            v.insert("dry_run".into(), json!(true));
                            v.insert("executed".into(), json!(false));
                        }
                    } else if let Some(seq) = seq {
                        let history = History {
                            before,
                            after: s.project.clone(),
                            before_preferences: prefs,
                            after_preferences: s.preferences.clone(),
                            seq,
                            store_id: s.store.identity(),
                            replacement: None,
                            replacement_source: None,
                        };
                        s.undo.push(history);
                        forget_redo(&mut s);
                        trim_history(&mut s);
                        while s.store.history_bytes().unwrap_or(0) > 128 * 1024 * 1024
                            && s.undo.len() > 1
                        {
                            let old = s.undo.remove(0);
                            if old.store_id == s.store.identity() {
                                let _ = s.store.prune_history(old.seq);
                            }
                        }
                    }
                } else if let Some(old) = s.previous_store.take() {
                    self.advance_document_epoch(&mut s);
                    let history = History {
                        before,
                        after: s.project.clone(),
                        before_preferences: prefs,
                        after_preferences: s.preferences.clone(),
                        seq: 0,
                        store_id: old.identity(),
                        replacement: Some(old),
                        replacement_source: previous_source,
                    };
                    s.undo.push(history);
                    forget_redo(&mut s);
                    while s.undo.iter().filter(|h| h.replacement.is_some()).count() > 3 {
                        s.undo.remove(0);
                    }
                }
                if mutation && !dry {
                    s.revision += 1;
                    self.revision_counter
                        .store(s.revision, std::sync::atomic::Ordering::Release);
                    if !in_transaction && command != "open" {
                        s.sync_selection()?;
                    }
                }
                if command != "preferences" {
                    if let Some(v) = value.as_object_mut() {
                        v.insert("revision".into(), json!(s.revision));
                        // Import replaces the backing store even when appending.
                        // Let a reviewed file queue follow exactly its own commit,
                        // while rejecting a subsequent switch to another workspace.
                        if command == "import_commit" {
                            v.insert(
                                "workspace_id".into(),
                                json!(self.workspace_identity_locked(&s)),
                            );
                        }
                    }
                }
                Ok(value)
            }
            Err(e) => {
                if let Some(old) = s.previous_store.take() {
                    s.store = old;
                }
                if in_transaction {
                    let _ = s
                        .store
                        .connection
                        .execute_batch("ROLLBACK TO operation; RELEASE operation");
                    s.project = before.clone();
                    s.preferences = prefs.clone();
                    let _ = s.sync_selection();
                    let _ = s.store.changed();
                }
                // Read failures have no metadata snapshot to restore. In particular,
                // a failed map request or coordinate conversion must never replace
                // the live project with the read-path placeholder above.
                if mutation {
                    s.project = before;
                    s.preferences = prefs;
                }
                Err(e)
            }
        };
        let current = s.revision;
        let store_id = s.store.opaque_identity();
        drop(s);
        if mutation && !dry {
            if let Ok(value) = &mut result {
                let external = file_commit.as_ref().is_some_and(|guard| guard.committed());
                if command != "preferences"
                    && (external || command == "open" || identity.effects().dirty)
                {
                    use crate::operation::{CommitKind, CommitReceipt};
                    value["commit_receipt"] = json!(CommitReceipt {
                        operation_id: format!("{store_id}:{current}"),
                        kind: if external {
                            CommitKind::ExternalFile
                        } else {
                            CommitKind::Workspace
                        },
                        store_id,
                        revision_before: revision.to_string(),
                        revision_after: current.to_string(),
                        committed: true,
                        cancel_requested: crate::operation::cancelled(),
                    });
                }
            }
        }
        if mutation && !dry && result.is_ok() {
            self.complete_workspace_change(
                command,
                current,
                lifecycle_path.as_deref(),
                new_document,
            );
        }
        crate::diagnostics::record(
            &self.data_dir,
            command,
            current,
            started.elapsed(),
            result.is_ok(),
        );
        if let (Some(key), Ok(value)) = (key, &result) {
            let mut cache = self.retries.lock().map_err(|_| "Retry cache unavailable")?;
            if value.to_string().len() < 1024 * 1024 {
                if cache.len() >= 128 {
                    cache.pop_front();
                }
                cache.push_back((key, fingerprint, value.clone()));
            }
        }
        result
    }
    fn invoke_raw(&self, command: &str, args: Value) -> Result<Value, String> {
        match command {
            "workspace_status"
            | "recovery_list"
            | "recovery_checkpoint"
            | "recovery_clear"
            | "recovery_restore"
            | "recovery_discard" => self.recovery_invoke(command, args),
            "autosave_unsaved" | "recovery_archive" => self.recovery_invoke(command, args),
            "selection_contains" => {
                let s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                let ids: Vec<String> = arg(&args, "ids")?;
                let mut selected = vec![];
                for id in ids {
                    let numeric = id.parse::<u64>().map_err(|_| "Invalid event ID")?;
                    if s.project.selected.contains(&numeric) {
                        selected.push(id)
                    }
                }
                Ok(json!({"selected":selected}))
            }
            "revision" => Ok(
                json!({"revision":self.revision_counter.load(std::sync::atomic::Ordering::Acquire)}),
            ),
            "export_selected" => self.export_selected(args),
            "file_probe" | "gis_layers" | "gis_load" | "gis_set" | "gis_remove" | "gis_read"
            | "gis_table" | "gis_connect" | "gis_refresh" => self.invoke_gis(command, args),
            "system_resources" => serde_json::to_value(crate::system_resources::sample())
                .map_err(|error| error.to_string()),
            "capabilities" => {
                let mut capabilities = json!({"version":env!("CARGO_PKG_VERSION"),"commands":crate::schema::COMMANDS,"storage":"indexed_sqlite","renderer":{"engine":"CesiumJS","backend":"WebGL2","webgpu_backend":false,"modes":["space-time","map","globe"],"attached_tools":["view_status","view_reset","view_navigate","view_capture","view_recording","view_profile","view_wait","view_playback","view_scenario"],"profiling":{"maximum_samples":6000,"maximum_active":2,"cpu_only":true,"video_companion":true},"scenarios":{"maximum_recipes":16,"maximum_steps":80,"maximum_seconds":120,"persistent_recipes":true},"playback_actions":["status","play","pause","configure","seek","step"],"capture":{"default_target":"app","targets":["app","map"],"windows":["main","si-chat"],"app_snapshot":"native WebView visible content; desktop only","video":{"command":"view_recording","platform":"macOS 15+","backend":"ScreenCaptureKit app window","format":"H.264 MP4","audio":false,"maximum_seconds":120,"maximum_bytes":268435456,"maximum_dimensions":[1920,1080]}},"navigation":["fit","fit_layer","look_at","zoom","north_up","flight_mode","flight_step","spectate","spectate_direction","spectate_stop"],"geographic_input":"WGS84 longitude, latitude, ellipsoid metres; heading clockwise from north; tilt zero=nadir","hardware_acceleration":"inspect on the target host; not inferred from API availability"},"max_csv_bytes":2147483648u64,"max_events":50000000u64,"render_budget":20000,"render_budget_options":[20000,100000],"display":{"default_mode":"auto","cluster_threshold":2000,"ui_max_cells":4000,"max_time_slabs":32,"heatmap_default":false,"bloom_default":false,"spatial_culling_default":true,"trail_tolerance_pixels":2,"exact_membership":true,"cold_query":"proportional to matching rows; cached base grids"},"page_limit":1000,"exact_ids":"decimal_u64_strings","time_resolution":"fractional_second","time_storage":"IEEE 754 binary64 Unix seconds; approximately 0.24 microsecond spacing near 2026; finer source strings retained","mutation_controls":["expected_revision","expected_workspace","dry_run","idempotency_key"],"batch":"atomic workspace operations","excel":"bounded workbook ingestion","analytics":{"discovery":"analytics_discover","describe":"analytics_describe","run":"analytics_run","result":"analytics_result","list":"analytics_list","remove":"analytics_remove","capabilities":crate::analytics::registry::NAMES,"sampling":"none","result_storage":"portable project database","max_results":32,"timeout_seconds":300},"analysis":"explicit bounded input budget","mcp_client":{"transports":["stdio","streamable_http"],"session_only":true,"explicit_tool_grants":true,"max_connections":16,"max_tools_per_connection":256,"max_response_bytes":2097152,"operation_timeout_seconds":60,"oauth":false,"browser_webmcp":cfg!(feature = "experimental-browser-webmcp")},"assistant":{"name":"Super Intelligence","commands_prefix":"si_","protocol":"OpenAI-compatible Chat Completions tools","providers":["openai-compatible"],"analysis_commands":["analysis_context","analysis_prepare","analysis_execute"],"app_intents":{"minimum_macos":"13.0","packaged_desktop":true,"actions":["workspace_summary","show_view","select_entity","recommend_analyses","find_track_gaps"]},"max_steps":16,"max_tool_calls":32,"key_storage":"session memory","file_access":"optional connection-scoped root","history":{"storage":"session memory","max_messages":32,"max_bytes":98304,"clear_command":"si_clear"}},"focused_ai":{"commands":["assist_status","assist_explain","assist_tags","assist_tags_apply"],"desktop_ui":"assist_ui","providers":["apple-local","connected"],"chat_history":false,"action_tools":false,"max_tag_events":25,"max_text_bytes_per_event":4000,"apply":"explicit additive review, expected workspace and revision, one Undo","cancellation":"job_cancel"},"aggregation":{"method":"fixed UTC windows and WGS84 anchored radius","streaming_import":true,"lossy":true,"partitions":["entity","category","source"]},"time_only_markers":"display-only geodesic triangles; source coordinates remain null","gis":{"formats":["shapefile","geopackage","geojson","topojson","kml","kmz","czml","gpx","tiles3d","gltf","glb","geotiff"],"services":["wms","cog","ogc_api_features"],"native_reference_layers":true,"event_import":true,"portable_assets":true,"max_layers":64,"max_reference_features":50000,"external_links":false},"geometry":{"polygon_anchor":"derived area-weighted WGS84 authalic surface center; holes subtract, multipart adds; can lie outside polygon", "format":"OGC WKT / EWKT SRID=4326","topology":"GeoRust validation and exact rectangle intersection","z_m":"preserved, not used as height/time"},"wmts":{"multiple_sources":true,"max_layers":64,"layer_preferences":"map_layers","layer_properties":["enabled","opacity","order","min_zoom","max_zoom"],"zoom":"view-centre projected camera resolution, minimum inclusive and maximum exclusive","transport":"direct disk cache, no proxy required","tile_plan":"paged full requested coverage","default_concurrency":8,"default_interval_ms":0}});
                self.apply_native_view_host(&mut capabilities)?;
                self.apply_native_recording_host(&mut capabilities)?;
                Ok(capabilities)
            }
            "diagnostics" => {
                let s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                Ok(
                    json!({"revision":s.revision,"store":s.store.cache_info(),"log_directory":self.data_dir.join("logs"),"pending_imports":s.pending.len(),"undo":s.undo.len(),"redo":s.redo.len()}),
                )
            }
            "view_snapshot_v1" => self.view_snapshot_v1(args),
            "snapshot" => {
                let s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                let p = &s.project;
                let mut v = if args["compact"].as_bool().unwrap_or(false) {
                    s.store.compact_summary(&p.filter)?
                } else {
                    s.store.summary_with_statistics(
                        &p.filter,
                        args["include_statistics"].as_bool().unwrap_or(true),
                    )?
                };
                if let Some((lo, hi)) = timeline_gis_range(&s, v["count"] != 0)? {
                    if v["time_bounds"] != json!([lo, hi]) && args["compact"] != true {
                        let histogram = s.store.histogram_in_range(&p.filter, lo, hi)?;
                        v["histogram"] = histogram["histogram"].clone();
                        v["selected_histogram"] = histogram["selected_histogram"].clone();
                    }
                    v["time_bounds"] = json!([lo, hi]);
                }
                let limit = args["selection_limit"].as_u64().unwrap_or(1000) as usize;
                for (k, value) in [
                    ("revision", json!(s.revision)),
                    ("workspace_id", json!(self.workspace_identity_locked(&s))),
                    ("name", json!(p.dataset.name)),
                    (
                        "selected",
                        json!(p
                            .selected
                            .iter()
                            .take(limit)
                            .map(u64::to_string)
                            .collect::<Vec<_>>()),
                    ),
                    ("selected_count", json!(p.selected.len())),
                    ("selection_limited", json!(p.selected.len() > limit)),
                    ("filter", json!(p.filter)),
                    (
                        "views",
                        if args["compact"] == true {
                            json!([])
                        } else {
                            json!(p
                                .views
                                .iter()
                                .map(|view| {
                                    let mut value=json!({"name":view.name,"mode":view.mode,"scene":view.scene,"filter":view.filter,"camera":view.camera,"selected":view.selected.iter().take(1000).map(u64::to_string).collect::<Vec<_>>()});
                                    value["selected_count"] = json!(view.selected.len());
                                    value["selection_limited"] = json!(view.selected.len() > 1000);
                                    value
                                })
                                .collect::<Vec<_>>())
                        },
                    ),
                    (
                        "groups",
                        if args["compact"] == true {
                            json!([])
                        } else {
                            json!(p.groups.iter().map(|group|json!({"name":group.name,"ids":group.ids.iter().take(1000).map(u64::to_string).collect::<Vec<_>>(),"ids_count":group.ids.len(),"ids_limited":group.ids.len()>1000})).collect::<Vec<_>>())
                        },
                    ),
                    ("scene", json!(p.scene)),
                    ("field_roles", json!(p.field_roles)),
                    ("gis_layers", json!(p.gis_layers)),
                    ("workspace", json!(p.workspace)),
                    ("imports", json!(p.imports)),
                    ("time_resolution", json!(p.time_resolution)),
                    ("preferences", json!(s.preferences)),
                    ("lifecycle", self.workspace_status()?),
                    ("undo", json!(s.undo.len())),
                    ("redo", json!(s.redo.len())),
                ] {
                    v[k] = value;
                }
                if args["compact"].as_bool().unwrap_or(false) {
                    for k in [
                        "histogram",
                        "selected_histogram",
                        "views",
                        "groups",
                        "workspace",
                        "imports",
                    ] {
                        v.as_object_mut().unwrap().remove(k);
                    }
                }
                Ok(v)
            }
            "analysis_context" => {
                let s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                let mut filter = s.project.filter.clone();
                let scope = args["scope"].as_str().unwrap_or("visible");
                if scope == "selected" {
                    filter.selected_only = true;
                }
                let table = s.store.ordered(&filter, None, "time", false)?;
                let sql = format!("SELECT COUNT(*),COUNT(e.lat),COUNT(DISTINCT CASE WHEN e.lat IS NOT NULL THEN e.entity END),MIN(e.time),MAX(e.time),SUM(CASE WHEN ({LOCATION_KIND_SQL})='{SHAPE_CENTER_KIND}' THEN 1 ELSE 0 END) FROM {table} o JOIN events e ON e.r=o.r");
                let (count, located, entities, start, end, derived): (
                    u64,
                    u64,
                    u64,
                    Option<f64>,
                    Option<f64>,
                    u64,
                ) = s
                    .store
                    .connection
                    .query_row(&sql, [], |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                            row.get::<_, Option<u64>>(5)?.unwrap_or(0),
                        ))
                    })
                    .map_err(|e| e.to_string())?;
                let sql = format!("SELECT COUNT(*),COALESCE(SUM(spatial),0) FROM (SELECT COUNT(e.lat)>=2 AND COUNT(DISTINCT CASE WHEN e.lat IS NOT NULL THEN e.time END)>=2 AS spatial FROM {table} o JOIN events e ON e.r=o.r GROUP BY e.entity HAVING COUNT(DISTINCT e.time)>=2)");
                let (tracks, spatial_tracks): (u64, u64) = s
                    .store
                    .connection
                    .query_row(&sql, [], |row| Ok((row.get(0)?, row.get(1)?)))
                    .map_err(|e| e.to_string())?;
                Ok(crate::analysis_assist::context(
                    s.revision,
                    scope,
                    count,
                    located,
                    entities,
                    tracks,
                    spatial_tracks,
                    derived,
                    start,
                    end,
                ))
            }
            "field_roles_set" => self.set_field_roles(args),
            "dataset_schema" => {
                let s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                let search = args["attribute_search"]
                    .as_str()
                    .unwrap_or("")
                    .to_lowercase();
                let matching: Vec<_> = s
                    .store
                    .columns(None)?
                    .into_iter()
                    .filter(|name| name.to_lowercase().contains(&search))
                    .collect();
                let count = matching.len();
                let offset = args["attribute_offset"].as_u64().unwrap_or(0) as usize;
                let limit = args["attribute_limit"]
                    .as_u64()
                    .map(|n| n as usize)
                    .unwrap_or(count);
                let attributes: Vec<_> = matching.into_iter().skip(offset).take(limit).collect();
                let mut types = serde_json::Map::new();
                if args["include_attribute_types"].as_bool().unwrap_or(false) {
                    for name in &attributes {
                        crate::operation::check()?;
                        let (present, numeric): (u64, u64) = s
                            .store
                            .connection
                            .query_row(
                                "SELECT count(*),count(num) FROM attributes WHERE key=?",
                                [name],
                                |r| Ok((r.get(0)?, r.get(1)?)),
                            )
                            .map_err(|e| e.to_string())?;
                        types.insert(name.clone(),json!({"field":format!("attribute:{name}"),"kind":if numeric==present {"numeric"} else if numeric==0 {"text"} else {"mixed"},"present_count":present,"numeric_count":numeric}));
                    }
                }
                let next = offset.saturating_add(attributes.len());
                let numeric_counts: Value = if args["include_attribute_types"]
                    .as_bool()
                    .unwrap_or(false)
                {
                    s.store.connection.query_row("SELECT count(value),count(lat),count(lon),count(time),count(end),count(json_extract(payload,'$.altitude.meters')) FROM events", [], |r| {
                        Ok(json!({"value":r.get::<_,u64>(0)?,"lat":r.get::<_,u64>(1)?,"lon":r.get::<_,u64>(2)?,"time":r.get::<_,u64>(3)?,"end":r.get::<_,u64>(4)?,"altitude_m":r.get::<_,u64>(5)?}))
                    }).map_err(|e| e.to_string())?
                } else {
                    json!({})
                };
                Ok(
                    json!({"canonical":["id","entity","time","end","lat","lon","category","label","value","related_to","tags","note","source","source_row","mgrs_precision","geometry_wkt","location_kind","altitude_m","altitude_reference"],"numeric_fields":["value","lat","lon","time","end","altitude_m"],"numeric_counts":numeric_counts,"field_roles":s.project.field_roles.iter().filter(|(field,_)| !field.starts_with("attribute:") || attributes.iter().any(|name| field.strip_prefix("attribute:")==Some(name.as_str()))).collect::<BTreeMap<_,_>>(),"attribute_types":types,"attribute_types_scope":"entire dataset, irrespective of display filters; imported attributes remain strings; numeric means finite Rust f64 parsing, without inferred units","derived":{"time_utc":"read-only ISO 8601 UTC projection of time","year_utc":"read-only integer UTC calendar year of time"},"attributes":attributes,"attribute_count":count,"next_attribute_offset":if next<count {Some(next)} else {None},"attributes_limited":next<count,"id_type":"decimal string","time_type":"UTC Unix seconds including fractional seconds","coordinates":"WGS84 DD","null_location":"no point location; polygons may use explicitly derived surface centers, labelled by location_kind","geometry":"OGC WKT, WGS84 X=longitude/Y=latitude; original Z/M retained, not used as height/time"}),
                )
            }
            "events" | "attribute_table" | "query" => {
                let s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                let offset = args["offset"].as_u64().unwrap_or(0) as usize;
                let limit = args["limit"].as_u64().unwrap_or(100) as usize;
                let source = args["source"].as_str();
                let f = query_filter(&s.project, &args, command != "attribute_table")?;
                let cell = args
                    .get("display_cell")
                    .cloned()
                    .map(serde_json::from_value::<crate::display::Cell>)
                    .transpose()
                    .map_err(|e| e.to_string())?;
                let signature = serde_json::to_string(&(
                    s.store.identity(),
                    s.store.query_stamp(f.selected_only),
                    &f,
                    source,
                    args["sort_by"].as_str().unwrap_or("time"),
                    args["descending"].as_bool().unwrap_or(false),
                    &cell,
                    args["table_search"].as_str().unwrap_or(""),
                ))
                .map_err(|e| e.to_string())?;
                use sha2::Digest;
                let signature = format!("{:x}", sha2::Sha256::digest(signature.as_bytes()));
                let offset = if let Some(cursor) = args["cursor"].as_str() {
                    use base64::Engine;
                    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
                        .decode(cursor)
                        .map_err(|_| "Invalid cursor")?;
                    let c: Value = serde_json::from_slice(&bytes).map_err(|_| "Invalid cursor")?;
                    if c["signature"] != signature {
                        return Err("CONFLICT: cursor is stale or query changed".into());
                    }
                    c["offset"].as_u64().ok_or("Invalid cursor")? as usize
                } else {
                    offset
                };
                let table = s.store.ordered_table(
                    &f,
                    source,
                    args["sort_by"].as_str().unwrap_or("time"),
                    args["descending"].as_bool().unwrap_or(false),
                    cell.as_ref(),
                    args["table_search"].as_str().unwrap_or(""),
                )?;
                let located = args["reveal_id"]
                    .as_str()
                    .map(|id| {
                        s.store
                            .table_offset(&table, id.parse().map_err(|_| "Invalid reveal ID")?)
                    })
                    .transpose()?;
                if args.get("reveal_id").is_some()
                    && (args.get("cursor").is_some() || args.get("id").is_some())
                {
                    return Err("Choose reveal_id or cursor/id, not both".into());
                }
                let offset = located
                    .flatten()
                    .map(|rank| rank / limit * limit)
                    .unwrap_or(offset);
                let count = s.store.table_count(&table)?;
                let columns = if command == "attribute_table" {
                    s.store.columns(source)?
                } else {
                    vec![]
                };
                let limited = columns.len() > 512;
                let canonical = [
                    "id",
                    "entity",
                    "time",
                    "end",
                    "lat",
                    "lon",
                    "category",
                    "label",
                    "value",
                    "related_to",
                    "tags",
                    "note",
                    "source",
                    "source_row",
                    "mgrs_precision",
                    "geometry_wkt",
                    "location_kind",
                    "altitude_m",
                    "altitude_reference",
                ];
                let columns: Vec<_> = canonical
                    .into_iter()
                    .map(str::to_owned)
                    .chain(
                        columns
                            .into_iter()
                            .take(512)
                            .map(|k| format!("attribute:{k}")),
                    )
                    .collect();
                let total_columns = columns.len();
                let column_offset = args["column_offset"].as_u64().unwrap_or(0) as usize;
                let windowed = command == "attribute_table" && args.get("column_limit").is_some();
                let columns = if windowed {
                    columns
                        .into_iter()
                        .skip(column_offset)
                        .take(args["column_limit"].as_u64().unwrap() as usize)
                        .collect::<Vec<_>>()
                } else {
                    columns
                };
                let mut request_fields = args.get("fields").and_then(Value::as_array).cloned();
                if windowed {
                    if request_fields.is_some() {
                        return Err("Choose fields or a column window, not both".into());
                    }
                    let mut names = vec![json!("id")];
                    for name in &columns {
                        if name != "id" {
                            names.push(json!(name));
                        }
                    }
                    request_fields = Some(names);
                }
                let fast_fields = request_fields.as_deref().filter(|fields| {
                    !args["id"].is_string() && !fields.iter().any(|v| v == "coordinate_formats")
                });
                let events = if let Some(fields) = fast_fields {
                    s.store.projected_page(&table, offset, limit, fields)?
                } else {
                    let rows = if let Some(id) = args["id"].as_str() {
                        s.store
                            .get(id.parse().map_err(|_| "Invalid ID")?)?
                            .into_iter()
                            .collect()
                    } else {
                        s.store.page_bounded(&table, offset, limit)?
                    };
                    let mut events = vec![];
                    for e in rows {
                        let mut v = crate::store::event_json(&e);
                        if command == "events" {
                            if let Some((latitude, longitude)) = e.location() {
                                let mut formats =
                                    coordinates::convert(coordinates::Coordinate::Dd {
                                        latitude,
                                        longitude,
                                    })?;
                                if let Some(precision) = e.mgrs_precision {
                                    formats.mgrs =
                                        coordinates::format_mgrs(latitude, longitude, precision)?;
                                    formats.mgrs_precision = precision;
                                    formats.mgrs_cell_size_m =
                                        Some(10f64.powi(5 - i32::from(precision)));
                                }
                                v["coordinate_formats"] = json!(formats)
                            }
                        }
                        if let Some(fields) = request_fields.as_ref() {
                            let mut projection = serde_json::Map::new();
                            for field in fields {
                                let field = field.as_str().unwrap();
                                if let Some(key) = field.strip_prefix("attribute:") {
                                    projection.insert(field.into(), v["attrs"][key].clone());
                                } else if field == "time_utc" {
                                    projection.insert(
                                        field.into(),
                                        json!(crate::timestamps::utc_time(e.time)),
                                    );
                                } else if field == "year_utc" {
                                    projection.insert(
                                        field.into(),
                                        json!(crate::timestamps::utc_year(e.time)),
                                    );
                                } else if let Some(value) = v.get(field) {
                                    projection.insert(field.into(), value.clone());
                                } else if field == "coordinate_formats" {
                                    projection.insert(field.into(), Value::Null);
                                } else {
                                    return Err(format!("Unknown projection field: {field}"));
                                }
                            }
                            v = Value::Object(projection)
                        }
                        events.push(v)
                    }
                    events
                };
                use base64::Engine;
                let count = if args["id"].is_string() {
                    events.len()
                } else {
                    count
                };
                let next = if !args["id"].is_string() && offset + events.len() < count {
                    Some(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
                        json!({"signature":signature,"offset":offset+events.len()}).to_string(),
                    ))
                } else {
                    None
                };
                Ok(
                    json!({"events":events,"count":count,"offset":offset,"limit":limit,"reveal_found":located.map(|rank| rank.is_some()),"next_cursor":next,"columns":columns,"columns_limited":limited,"total_columns":total_columns,"column_offset":column_offset,"source":source,"apply_filter":args["apply_filter"].as_bool().unwrap_or(command!="attribute_table")}),
                )
            }
            "space_time_aggregate" | "aggregate_apply" => {
                let mut s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                let options: crate::aggregation::Options = arg(&args, "aggregation")?;
                let mut accumulator =
                    crate::aggregation::Accumulator::new(&self.data_dir, options.clone())?;
                let table = s.store.ordered(
                    &query_filter(&s.project, &args, true)?,
                    args["source"].as_str(),
                    "time",
                    false,
                )?;
                let mut query = s
                    .store
                    .connection
                    .prepare(&format!(
                        "SELECT e.payload FROM {table} o JOIN events e ON e.r=o.r ORDER BY o.pos"
                    ))
                    .map_err(|e| e.to_string())?;
                let mut rows = query.query([]).map_err(|e| e.to_string())?;
                while let Some(row) = rows.next().map_err(|e| e.to_string())? {
                    let text: String = row.get(0).map_err(|e| e.to_string())?;
                    let event: Event = serde_json::from_str(&text).map_err(|e| e.to_string())?;
                    accumulator.push(&event)?;
                }
                drop(rows);
                drop(query);
                if command == "space_time_aggregate" {
                    return accumulator.preview(args["limit"].as_u64().unwrap_or(100) as usize);
                }
                let staged = crate::store::DataStore::new(&self.data_dir)?;
                let retained = accumulator.write(&staged)?;
                staged.checkpoint()?;
                let scene = s.project.scene.clone();
                let mut provenance = s.project.provenance.clone();
                for credit in &mut provenance {
                    credit.changes.push_str(&format!("; TimeScope anchored space/time aggregation: window_minutes={}, radius_m={}, input_count={}, retained={}", options.window_minutes, options.radius_m, accumulator.input_count, retained));
                }
                let mut derived = Project::new(Dataset {
                    name: format!("{} (aggregated)", s.project.dataset.name),
                    events: vec![],
                });
                derived.scene = scene;
                derived.provenance = provenance;
                derived.validate()?;
                let old = std::mem::replace(&mut s.store, staged);
                s.previous_store = Some(old);
                s.project = derived;
                Ok(
                    json!({"input_count":accumulator.input_count,"retained":retained,"aggregated":accumulator.input_count-retained,"undoable":true}),
                )
            }
            "aggregate" => {
                let s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                s.store.aggregate(
                    &query_filter(&s.project, &args, true)?,
                    args["source"].as_str(),
                    args["group_by"].as_str().unwrap_or("entity"),
                    args["field"].as_str().unwrap_or("value"),
                    args["limit"].as_u64().unwrap_or(100) as usize,
                )
            }
            "statistics" => {
                let s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                let report = s.store.statistics(
                    &query_filter(&s.project, &args, true)?,
                    args["source"].as_str(),
                    args["field"].as_str().unwrap_or("value"),
                    args["other_field"].as_str(),
                )?;
                serde_json::to_value(report).map_err(|e| e.to_string())
            }
            "time_parse" => {
                let order = match args["date_order"].as_str().unwrap_or("auto") {
                    "dmy" => crate::timestamps::DateOrder::Dmy,
                    "mdy" => crate::timestamps::DateOrder::Mdy,
                    _ => crate::timestamps::DateOrder::Auto,
                };
                let epoch = crate::timestamps::parse(
                    args["value"].as_str().unwrap(),
                    &crate::timestamps::Options {
                        order,
                        offset_minutes: args["timezone_offset_minutes"].as_i64().unwrap_or(0)
                            as i32,
                        ..Default::default()
                    },
                )?;
                Ok(
                    json!({"epoch":epoch,"time_utc":crate::timestamps::utc_time(epoch),"year_utc":crate::timestamps::utc_year(epoch),"precision":"fractional_second"}),
                )
            }
            "render_geometries" => {
                let s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                let f = query_filter(&s.project, &args, true)?;
                let viewport = viewport_bounds(&args)?;
                // Point-only workspaces have no shape packet to build. Check the
                // existing partial geometry index before ordering/scanning every
                // visible point. Read the index each time so edits and Undo cannot
                // leave a cached empty result behind.
                if !s.store.has_geometries()? {
                    return serde_json::to_value(crate::api::GeometryPacket {
                        limited: false, features: vec![], count: 0,
                        offset: args["offset"].as_u64().unwrap_or(0) as usize,
                        vertex_count: 0, bounds: None, revision: s.revision,
                        semantics: "WGS84 X/Y geometry; Z/M preserved in source WKT, not used as altitude/time. Polygon rings include holes.".into(),
                    }).map_err(|error| error.to_string());
                }
                let table = s.store.ordered_with_bounds(
                    &f,
                    args["source"].as_str(),
                    "time",
                    false,
                    viewport.as_ref(),
                )?;
                let latest = s
                    .project
                    .scene
                    .measurement
                    .as_ref()
                    .is_some_and(|m| m.latest_per_entity);
                let cte = format!("WITH visible_shapes AS (SELECT e.id,e.id_key,e.entity,e.time,e.geometry_wkt,e.value,o.pos,ROW_NUMBER() OVER (PARTITION BY e.entity ORDER BY e.time DESC,e.id_key DESC) AS recency FROM {table} o JOIN events e ON e.r=o.r WHERE e.geometry_wkt IS NOT NULL AND (e.lat IS NULL OR ({LOCATION_KIND_SQL})='{SHAPE_CENTER_KIND}'))");
                let condition = if latest { "WHERE recency=1" } else { "" };
                let count: usize = s
                    .store
                    .connection
                    .query_row(
                        &format!("{cte} SELECT count(*) FROM visible_shapes {condition}"),
                        [],
                        |r| r.get(0),
                    )
                    .map_err(|e| e.to_string())?;
                let offset = args["offset"].as_u64().unwrap_or(0) as usize;
                let limit = args["limit"].as_u64().unwrap_or(500) as usize;
                let budget = args["max_vertices"].as_u64().unwrap_or(20000) as usize;
                let mut query = s.store.connection.prepare(&format!("{cte} SELECT id,entity,time,geometry_wkt,value FROM visible_shapes {condition} ORDER BY pos LIMIT ? OFFSET ?")).map_err(|e| e.to_string())?;
                let mut rows = query
                    .query(rusqlite::params![limit, offset])
                    .map_err(|e| e.to_string())?;
                let mut features = vec![];
                let mut vertices = 0;
                let mut bounds: Option<[f64; 4]> = None;
                while let Some(row) = rows.next().map_err(|e| e.to_string())? {
                    crate::operation::check()?;
                    let text: String = row.get(3).map_err(|e| e.to_string())?;
                    let shape = crate::geometry::parse(&text)?;
                    if vertices + shape.vertex_count > budget {
                        break;
                    }
                    vertices += shape.vertex_count;
                    if let Some(b) = shape.bounds {
                        if let Some(bounds) = bounds.as_mut() {
                            bounds[0] = bounds[0].min(b[0]);
                            bounds[1] = bounds[1].min(b[1]);
                            bounds[2] = bounds[2].max(b[2]);
                            bounds[3] = bounds[3].max(b[3]);
                        } else {
                            bounds = Some(b)
                        }
                    }
                    features.push(crate::api::GeometryFeature {
                        id: row.get(0).map_err(|e| e.to_string())?,
                        entity: row.get(1).map_err(|e| e.to_string())?,
                        time: row.get(2).map_err(|e| e.to_string())?,
                        value: row.get(4).map_err(|e| e.to_string())?,
                        symbol: None,
                        shape,
                    });
                }
                if !s.project.scene.layer_styles.is_empty() {
                    let ids = features
                        .iter()
                        .map(|feature| feature.id.clone())
                        .collect::<Vec<_>>();
                    let symbols = s
                        .store
                        .render_symbols(&ids, &s.project.scene.layer_styles)?;
                    for feature in &mut features {
                        feature.symbol = symbols.get(&feature.id).copied();
                    }
                }
                serde_json::to_value(crate::api::GeometryPacket{limited:offset+features.len()<count,features,count,offset,vertex_count:vertices,bounds,revision:s.revision,semantics:"WGS84 X/Y geometry; Z/M preserved in source WKT, not used as altitude/time. Polygon rings include holes.".into()}).map_err(|e|e.to_string())
            }
            "display_data" => {
                let s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                let mut viewport = viewport_bounds(&args)?;
                if args["flat"] == true {
                    if let Some(bounds) = &mut viewport {
                        bounds.south = bounds.south.max(-85.0511287798066);
                        bounds.north = bounds.north.min(85.0511287798066);
                    } else {
                        viewport = Some(crate::model::GeoBounds {
                            south: -85.0511287798066,
                            north: 85.0511287798066,
                            west: -180.,
                            east: 180.,
                        });
                    }
                }
                let mut packet = s.store.display_grid(
                    &s.project.filter,
                    viewport.as_ref(),
                    crate::display::GridRequest {
                        shape: if args["density_shape"] == "hexagon" {
                            crate::display::DensityShape::Hexagon
                        } else {
                            crate::display::DensityShape::Square
                        },
                        level: args["level"].as_u64().unwrap_or(4) as u8,
                        minutes: args["time_bin_minutes"].as_i64().unwrap_or(0),
                        partition: args["partition"].as_str().unwrap_or("all"),
                        weight: args["weight"].as_str().unwrap_or("count"),
                        limit: args["max_cells"].as_u64().unwrap_or(4000) as usize,
                    },
                )?;
                packet.revision = s.revision;
                serde_json::to_value(packet).map_err(|e| e.to_string())
            }
            "render_data" => {
                let s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                let budget = args["max_points"].as_u64().unwrap_or(20000) as usize;
                let mut f = s.project.filter.clone();
                let playback_pool = args["playback_pool"].as_bool().unwrap_or(false);
                if playback_pool {
                    // Read-only preparation: retain every non-temporal predicate.
                    f.start = None;
                    f.end = None;
                }
                if args["selected_only"].as_bool().unwrap_or(false) {
                    f.selected_only = true
                }
                let viewport = viewport_bounds(&args)?;
                let altitude_mode = (s.project.scene.mode == "globe"
                    && s.project.scene.globe_altitude)
                    || (matches!(s.project.scene.mode.as_str(), "" | "space-time")
                        && s.project.scene.time_altitude);
                if altitude_mode {
                    f.predicates.push(crate::model::Predicate {
                        field: "altitude_m".into(),
                        op: crate::model::Operator::Greater,
                        value: "-12001".into(),
                    });
                    f.predicates.push(crate::model::Predicate {
                        field: "altitude_reference".into(),
                        op: crate::model::Operator::NotEquals,
                        value: "unspecified".into(),
                    });
                }
                let (mut rows, count) = s.store.render_viewport(&f, budget, viewport.as_ref())?;
                if playback_pool && count > budget {
                    return Err("UNAVAILABLE: GPU playback requires at most 100,000 located instantaneous point events".into());
                }
                // A complete point projection already validated every record.
                if playback_pool && (viewport.is_some() || !s.store.has_point_timeline(&f)?) {
                    let all = s.store.ordered(&f, None, "time", false)?;
                    if s.store.table_count(&all)? != count {
                        return Err("UNAVAILABLE: GPU playback requires at most 100,000 located instantaneous point events".into());
                    }
                    // Compact render rows intentionally omit duration and WKT.
                    // Check those fields in the authoritative indexed store.
                    for field in ["end", "geometry_wkt"] {
                        let mut rich = f.clone();
                        rich.predicates.push(crate::model::Predicate {
                            field: field.into(),
                            op: crate::model::Operator::NotEquals,
                            value: String::new(),
                        });
                        let table = s.store.ordered(&rich, None, "time", false)?;
                        if s.store.table_count(&table)? > 0 {
                            return Err(
                                "UNAVAILABLE: duration and geometry records use standard playback"
                                    .into(),
                            );
                        }
                    }
                }
                let mut selected_located_count = if f.selected_only {
                    count
                } else if rows.len() == count {
                    rows.iter()
                        .filter(|e| s.project.selected.contains(&e.id))
                        .count()
                } else {
                    0
                };
                if rows.len() < count && !f.selected_only && !s.project.selected.is_empty() {
                    let mut selected_filter = f.clone();
                    selected_filter.selected_only = true;
                    let reserve = (budget / 4).clamp(1, 5000);
                    let (selected_rows, selected_count) =
                        s.store
                            .render_viewport(&selected_filter, reserve, viewport.as_ref())?;
                    selected_located_count = selected_count;
                    let ids: BTreeSet<_> = selected_rows.iter().map(|e| e.id).collect();
                    rows = rows
                        .into_iter()
                        .filter(|e| !ids.contains(&e.id))
                        .take(budget.saturating_sub(selected_rows.len()))
                        .chain(selected_rows)
                        .collect();
                }
                let inferred_filter =
                    if !playback_pool && args["include_time_only"] == true && !altitude_mode {
                        &s.project.filter
                    } else {
                        &f
                    };
                let (mut inferred, unlocated_count, inferred_metadata) = s.store.inferred_markers(
                    inferred_filter,
                    if count < budget {
                        budget - count
                    } else {
                        (budget / 4).clamp(2, 5000)
                    },
                )?;
                if playback_pool && unlocated_count > 0 {
                    return Err("UNAVAILABLE: GPU playback requires located point events".into());
                }
                if altitude_mode {
                    inferred.clear();
                }
                if let Some(viewport) = &viewport {
                    inferred.retain(|e| {
                        e.location()
                            .is_some_and(|(lat, lon)| viewport.contains(lat, lon))
                    });
                }
                let inferred_ids: BTreeSet<_> = inferred.iter().map(|e| e.id).collect();
                if !inferred.is_empty() {
                    // Keep selected evidence when reserving space for time-only markers.
                    rows.sort_by_key(|e| !s.project.selected.contains(&e.id));
                    rows.truncate(budget.saturating_sub(inferred.len()));
                    rows.extend(inferred);
                }
                if rows.iter().any(|e| e.location().is_none()) {
                    return Err("Event payload does not match its location index".into());
                }
                // Sort pointers to avoid moving full event payloads for each
                // playback window. Consecutive equal names share one index.
                let mut ordered: Vec<_> = rows.iter().collect();
                ordered.sort_by(|a, b| {
                    a.entity
                        .cmp(&b.entity)
                        .then_with(|| a.time.total_cmp(&b.time))
                        .then_with(|| a.id.cmp(&b.id))
                });
                let mut names = Vec::new();
                let stride = if rows.iter().any(|e| e.altitude.is_some()) {
                    48
                } else {
                    32
                };
                let mut bytes = Vec::with_capacity(rows.len() * stride);
                let mut ids = Vec::with_capacity(rows.len());
                let mut shape_center_ids = vec![];
                for e in ordered {
                    if names.last() != Some(&e.entity) {
                        names.push(e.entity.clone());
                    }
                    if e.location_kind.as_deref() == Some(SHAPE_CENTER_KIND) {
                        shape_center_ids.push(e.id.to_string());
                    }
                    bytes.extend_from_slice(&e.lon.unwrap().to_le_bytes());
                    bytes.extend_from_slice(&e.lat.unwrap().to_le_bytes());
                    bytes.extend_from_slice(&e.time.to_le_bytes());
                    bytes.extend_from_slice(&((names.len() - 1) as u32).to_le_bytes());
                    bytes.extend_from_slice(&(e.value.unwrap_or(1.) as f32).to_le_bytes());
                    if stride == 48 {
                        bytes.extend_from_slice(
                            &e.altitude
                                .map(|a| a.meters)
                                .unwrap_or(f64::NAN)
                                .to_le_bytes(),
                        );
                        bytes.push(e.altitude.map(|a| a.reference.code()).unwrap_or(0));
                        bytes.extend_from_slice(&[0; 7]);
                    }
                    ids.push(e.id.to_string())
                }
                use base64::Engine;
                let symbols = s
                    .store
                    .render_symbols(&ids, &s.project.scene.layer_styles)?;
                let symbols = (!symbols.is_empty()).then(|| {
                    let packed: Vec<_> = ids
                        .iter()
                        .flat_map(|id| symbols.get(id).copied().unwrap_or(0).to_le_bytes())
                        .collect();
                    base64::engine::general_purpose::STANDARD.encode(packed)
                });
                serde_json::to_value(crate::api::PackedRender {
                    revision: s.revision,
                    stride,
                    data: base64::engine::general_purpose::STANDARD.encode(bytes),
                    symbols,
                    rendered_count: ids.len(),
                    ids,
                    entities: names,
                    located_count: count,
                    unlocated_count,
                    inferred_ids: inferred_ids.iter().map(u64::to_string).collect(),
                    inferred_markers: inferred_metadata,
                    shape_center_ids,
                    lod: count + unlocated_count > budget,
                    max_points: budget,
                    sampling: "uniform time-order representatives plus selected evidence".into(),
                    selected_located_count,
                    time_bounds: s.store.time_bounds()?,
                })
                .map_err(|e| e.to_string())
            }
            "selection_pick" => {
                let selected = self
                    .state
                    .lock()
                    .map_err(|_| "Workspace unavailable")?
                    .project
                    .selected
                    .clone();
                let mut result = self.invoke_raw("select", args)?;
                let mut s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                s.sync_selection()?;
                let revision = s.revision + 1;
                s.pick_restore = Some(PickRestore {
                    revision,
                    workspace: self.workspace_identity_locked(&s),
                    selection_version: s.store.selection_version(),
                    data_version: s.store.query_stamp(true).0,
                    expires: std::time::Instant::now() + std::time::Duration::from_secs(5),
                    selected,
                });
                result["pick_revision"] = json!(revision);
                Ok(result)
            }
            "selection_restore" => {
                let mut s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                let revision: u64 = arg(&args, "pick_revision")?;
                self.validate_pick_restore(&s, revision)?;
                s.project.selected = s.pick_restore.take().unwrap().selected;
                Ok(json!({"selected":s.project.selected.len()}))
            }
            "select" | "select_visible" | "select_query" => {
                let mut s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                let mode = args["mode"].as_str().unwrap_or("replace");
                let ids: BTreeSet<u64> = if command == "select" {
                    let ids: Vec<String> = arg(&args, "ids")?;
                    let ids = ids
                        .iter()
                        .map(|id| id.parse().map_err(|_| "Invalid event ID"))
                        .collect::<Result<BTreeSet<_>, _>>()?;
                    for id in &ids {
                        if s.store.get(*id)?.is_none() {
                            return Err("Selection refers to missing events".into());
                        }
                    }
                    ids
                } else if let Some(radius) = args.get("radius") {
                    let latitude = radius["latitude"].as_f64().ok_or("Invalid latitude")?;
                    let longitude = radius["longitude"].as_f64().ok_or("Invalid longitude")?;
                    let meters = radius["meters"].as_f64().ok_or("Invalid radius")?;
                    if !latitude.is_finite()
                        || !longitude.is_finite()
                        || !meters.is_finite()
                        || !(-90.0..=90.0).contains(&latitude)
                        || !(-180.0..=180.0).contains(&longitude)
                        || meters <= 0.0
                    {
                        return Err("INVALID_ARGUMENT: invalid radius query".into());
                    }
                    let f = query_filter(&s.project, &args, true)?;
                    s.store.radius_ids(
                        &f,
                        args["source"].as_str(),
                        (latitude, longitude),
                        meters,
                    )?
                } else if let Some(ids) = args["_chart_ids"].as_array() {
                    ids.iter()
                        .map(|v| {
                            v.as_str()
                                .unwrap()
                                .parse::<u64>()
                                .map_err(|e| e.to_string())
                        })
                        .collect::<Result<_, _>>()?
                } else if let Some(range) = args.get("table_range") {
                    if args.get("display_cells").is_some() {
                        return Err("INVALID_ARGUMENT: choose table_range or display_cells".into());
                    }
                    let f = query_filter(&s.project, &args, true)?;
                    let cell = args
                        .get("display_cell")
                        .cloned()
                        .map(serde_json::from_value::<crate::display::Cell>)
                        .transpose()
                        .map_err(|e| e.to_string())?;
                    let table = s.store.ordered_table(
                        &f,
                        args["source"].as_str(),
                        range["sort_by"].as_str().unwrap_or("time"),
                        range["descending"].as_bool().unwrap_or(false),
                        cell.as_ref(),
                        args["table_search"].as_str().unwrap_or(""),
                    )?;
                    let parse = |key: &str| {
                        range[key]
                            .as_str()
                            .ok_or("Missing range ID")?
                            .parse::<u64>()
                            .map_err(|_| "Invalid range ID")
                    };
                    let range = (parse("anchor")?, parse("target")?);
                    return s.select_table(&table, Some(range), mode);
                } else if let Some(cells) = args.get("display_cells") {
                    if args.get("display_cell").is_some() {
                        return Err("INVALID_ARGUMENT: choose display_cell or display_cells".into());
                    }
                    let cells: Vec<crate::display::Cell> =
                        serde_json::from_value(cells.clone()).map_err(|e| e.to_string())?;
                    let f = query_filter(&s.project, &args, true)?;
                    s.store
                        .display_members(&f, args["source"].as_str(), &cells)?
                } else {
                    let mut f = query_filter(&s.project, &args, true)?;
                    if let Some(entity) = args["entity"].as_str() {
                        f.predicates.push(Predicate {
                            field: "entity".into(),
                            op: Operator::Equals,
                            value: entity.into(),
                        })
                    }
                    let cell = args
                        .get("display_cell")
                        .cloned()
                        .map(serde_json::from_value::<crate::display::Cell>)
                        .transpose()
                        .map_err(|e| e.to_string())?;
                    let table = s.store.ordered_table(
                        &f,
                        args["source"].as_str(),
                        "time",
                        false,
                        cell.as_ref(),
                        args["table_search"].as_str().unwrap_or(""),
                    )?;
                    if let Some(bin) = args["bin"].as_u64() {
                        let (lo, hi) = match timeline_gis_range(&s, s.store.count()? > 0)? {
                            Some(bounds) => bounds,
                            None => s.store.time_bounds()?,
                        };
                        s.store.histogram_members(&table, lo, hi, bin)?
                    } else {
                        return s.select_table(&table, None, mode);
                    }
                };
                match mode {
                    "replace" => s.project.selected = Arc::new(ids),
                    "add" => Arc::make_mut(&mut s.project.selected).extend(ids),
                    "subtract" => {
                        Arc::make_mut(&mut s.project.selected).retain(|id| !ids.contains(id))
                    }
                    "toggle" => {
                        let selection = Arc::make_mut(&mut s.project.selected);
                        for id in ids {
                            if !selection.insert(id) {
                                selection.remove(&id);
                            }
                        }
                    }
                    _ => return Err("Unknown selection mode".into()),
                }
                s.pick_restore = None;
                Ok(json!({"selected":s.project.selected.len()}))
            }
            "filter" => {
                let f: Filter = arg(&args, "filter")?;
                crate::project::validate_filter(&f)?;
                let mut state = self.state.lock().map_err(|_| "Workspace unavailable")?;
                for field in f.facet_fields.values() {
                    if let Some(key) = field.strip_prefix("attribute:") {
                        if !crate::store::attribute_exists(&state.store.connection, key)
                            .map_err(|e| e.to_string())?
                        {
                            return Err(format!("INVALID_ARGUMENT: unknown sidebar field {field:?}; inspect dataset_schema"));
                        }
                    }
                }
                state.project.filter = f;
                Ok(json!({"ok":true}))
            }
            "import_preview"
            | "gis_import_preview"
            | "import_validate"
            | "import_commit"
            | "import_review"
            | "import_rejections_export" => self.import_invoke(command, args),
            "demo_catalog" => Ok(json!({"demos":crate::demos::DEMOS})),
            "demo_open" => {
                let mut project = crate::demos::load(&arg::<String>(&args, "id")?, &self.data_dir)?;
                let loaded = self.loaded_preferences(&project, None)?;
                let mut store = crate::store::DataStore::new(&self.data_dir)?;
                if project.dataset.events.len() > crate::model::MAX_EVENTS {
                    store.load_bundled_events(&std::mem::take(&mut project.dataset.events))?;
                } else {
                    store.load_events(std::mem::take(&mut project.dataset.events))?;
                }
                let mut s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                let mut live_terrain = self.terrain.lock().map_err(|_| "Terrain unavailable")?;
                crate::operation::check()?;
                if let Some(mut preferences) = loaded.preferences {
                    preferences.liquid_glass = s.preferences.liquid_glass;
                    s.preferences = preferences;
                    *live_terrain = loaded.terrain;
                }
                let old = std::mem::replace(&mut s.store, store);
                s.previous_store = Some(old);
                s.project = project;
                Ok(json!({"ok":true,"scene":s.project.scene,"missing_resources":loaded.missing}))
            }
            "demo" => {
                let mut s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                let mut project = Project::new(crate::demo::dataset());
                let mut store = crate::store::DataStore::new(&self.data_dir)?;
                store.load_events(std::mem::take(&mut project.dataset.events))?;
                let old = std::mem::replace(&mut s.store, store);
                s.previous_store = Some(old);
                s.project = project;
                Ok(json!({"ok":true}))
            }
            "analyze" => {
                let pattern: Pattern = arg(&args, "pattern")?;
                let parameters = args
                    .get("parameters")
                    .map(|v| {
                        serde_json::from_value::<Parameters>(v.clone()).map_err(|e| e.to_string())
                    })
                    .transpose()?
                    .unwrap_or_default();
                let (mut events, count, revision) = {
                    let s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                    let f = query_filter(&s.project, &args, true)?;
                    let table = s.store.ordered(&f, None, "time", false)?;
                    let count = s.store.table_count(&table)?;
                    let cap = args["max_events"].as_u64().unwrap_or(200000) as usize;
                    (
                        s.store.compact_page(&table, 0, count.min(cap))?,
                        count,
                        s.revision,
                    )
                };
                for e in &mut events {
                    e.attrs.clear();
                    e.note.clear();
                }
                let report = analysis::run(&events, pattern, &parameters);
                let limit = args["limit"].as_u64().unwrap_or(100) as usize;
                let offset = args["offset"].as_u64().unwrap_or(0) as usize;
                let findings:Vec<_>=report.findings.iter().skip(offset).take(limit).map(|f|json!({"ids":f.ids.iter().take(10000).map(u64::to_string).collect::<Vec<_>>(),"ids_count":f.ids.len(),"ids_limited":f.ids.len()>10000,"summary":f.summary,"metric":f.metric})).collect();
                Ok(
                    json!({"revision":revision,"count":report.findings.len(),"limited":report.limited||events.len()<count,"input_count":count,"evaluated_count":events.len(),"candidate_visits":report.candidate_visits,"input_limited":events.len()<count,"offset":offset,"limit":limit,"findings":findings}),
                )
            }
            "edit" | "edit_many" | "reassign" | "tag" | "assist_tags_apply" | "delete" => {
                let mut s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                let ids: Vec<u64> = if command == "edit" {
                    vec![args["id"]
                        .as_str()
                        .unwrap()
                        .parse()
                        .map_err(|_| "Invalid ID")?]
                } else if command == "edit_many" {
                    arg::<Vec<String>>(&args, "ids")?
                        .iter()
                        .map(|id| id.parse().map_err(|_| "Invalid ID"))
                        .collect::<Result<_, _>>()?
                } else if command == "assist_tags_apply" {
                    let mut ids = BTreeSet::new();
                    for item in args["items"].as_array().unwrap() {
                        let id = item["id"]
                            .as_str()
                            .unwrap()
                            .parse()
                            .map_err(|_| "Invalid Event ID")?;
                        if !ids.insert(id) {
                            return Err("INVALID_ARGUMENT: duplicate Event IDs".into());
                        }
                        crate::si::features::clean_tags(&item["tags"])?;
                    }
                    ids.into_iter().collect()
                } else {
                    s.project.selected.iter().copied().collect()
                };
                if ids.is_empty() {
                    return Err("Select events first".into());
                }
                let text = args["value"].as_str().unwrap_or("").trim();
                if matches!(command, "reassign" | "tag") && text.is_empty() {
                    return Err("Provide a nonempty value".into());
                }
                for &id in &ids {
                    let old = s.store.get(id)?.ok_or("Event not found")?;
                    if command == "delete" {
                        s.store.delete(id)?;
                    } else {
                        let mut next = old.clone();
                        if command == "reassign" {
                            next.entity = text.into()
                        } else if command == "tag" {
                            next.tags.insert(text.into());
                        } else if command == "assist_tags_apply" {
                            let item = args["items"]
                                .as_array()
                                .unwrap()
                                .iter()
                                .find(|item| {
                                    item["id"].as_str().and_then(|id| id.parse::<u64>().ok())
                                        == Some(id)
                                })
                                .unwrap();
                            for tag in crate::si::features::clean_tags(&item["tags"])? {
                                if !next.tags.iter().any(|old| old.to_lowercase() == tag) {
                                    next.tags.insert(tag);
                                }
                            }
                        } else {
                            let mut value =
                                serde_json::to_value(&old).map_err(|e| e.to_string())?;
                            for (k, v) in args["changes"].as_object().unwrap() {
                                value[k] = v.clone()
                            }
                            next = serde_json::from_value(value).map_err(|e| e.to_string())?;
                            if args["changes"].get("geometry_wkt").is_some() {
                                if let Some(text) = &next.geometry_wkt {
                                    let shape = crate::geometry::parse(text)?;
                                    if shape.kind == "Point" && shape.points.len() == 1 {
                                        next.lon = Some(shape.points[0][0]);
                                        next.lat = Some(shape.points[0][1]);
                                    } else {
                                        next.lon = None;
                                        next.lat = None;
                                    }
                                }
                            } else if next.lat != old.lat || next.lon != old.lon {
                                next.geometry_wkt = None;
                            }
                            if args["changes"].get("geometry_wkt").is_some() {
                                next.location_kind = None;
                                next.derive_shape_center()?;
                            } else if next.geometry_wkt.is_none() {
                                next.location_kind = None;
                            }
                            if next.lat != old.lat || next.lon != old.lon {
                                next.mgrs_precision = None
                            }
                        }
                        next.validate()?;
                        s.store.insert(&next)?;
                    }
                }
                if command == "delete" {
                    let deleted: BTreeSet<_> = ids.iter().copied().collect();
                    s.project.selected = Default::default();
                    for v in &mut s.project.views {
                        Arc::make_mut(&mut v.selected).retain(|id| !deleted.contains(id));
                    }
                    for g in &mut s.project.groups {
                        Arc::make_mut(&mut g.ids).retain(|id| !deleted.contains(id));
                    }
                }
                s.store.changed()?;
                Ok(json!({"ok":true,"changed":ids.len()}))
            }
            "undo" | "redo" => {
                let mut s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                let undo = command == "undo";
                let mut history =
                    if undo { s.undo.pop() } else { s.redo.pop() }.ok_or("History is empty")?;
                if history.replacement.is_some() {
                    if let Err(error) = self.swap_history_source(&mut history.replacement_source) {
                        if undo {
                            s.undo.push(history);
                        } else {
                            s.redo.push(history);
                        }
                        return Err(error);
                    }
                    let store = history.replacement.take().unwrap();
                    history.replacement = Some(std::mem::replace(&mut s.store, store));
                    self.advance_document_epoch(&mut s);
                } else if let Err(e) = if history.store_id == s.store.identity() {
                    s.store.replay_history(history.seq, undo)
                } else {
                    Err("UNAVAILABLE: history references another working database".into())
                } {
                    if undo {
                        s.undo.push(history)
                    } else {
                        s.redo.push(history)
                    }
                    return Err(e);
                }
                s.project = if undo {
                    history.before.clone()
                } else {
                    history.after.clone()
                };
                let liquid_glass = s.preferences.liquid_glass;
                s.preferences = if undo {
                    history.before_preferences.clone()
                } else {
                    history.after_preferences.clone()
                };
                s.preferences.liquid_glass = liquid_glass;
                *self.terrain.lock().map_err(|_| "Terrain unavailable")? =
                    TerrainCatalog::from_preferences(&s.preferences)
                        .ok()
                        .flatten();
                if undo {
                    s.redo.push(history)
                } else {
                    s.undo.push(history)
                }
                Ok(json!({"ok":true,"scene":s.project.scene}))
            }
            "save_view" | "save_group" => {
                let name: String = arg(&args, "name")?;
                if name.trim().is_empty() {
                    return Err("Provide a name".into());
                }
                let mut s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                if s.project.views.len() >= 200 || s.project.groups.len() >= 500 {
                    return Err("Saved context limit reached".into());
                }
                let p = &s.project;
                if command == "save_group" {
                    let group = Group {
                        name,
                        ids: p.selected.clone(),
                    };
                    s.project.groups.push(group);
                } else {
                    let scene = args
                        .get("scene")
                        .map(|v| {
                            serde_json::from_value::<SceneState>(v.clone())
                                .map_err(|e| e.to_string())
                        })
                        .transpose()?
                        .unwrap_or_else(|| p.scene.clone());
                    scene.validate()?;
                    let view = SavedView {
                        name,
                        scene,
                        mode: p.mode,
                        filter: p.filter.clone(),
                        selected: p.selected.clone(),
                        camera: p.camera.clone(),
                    };
                    s.project.views.push(view);
                }
                Ok(json!({"ok":true}))
            }
            "restore_view" | "restore_group" => {
                let index: usize = arg(&args, "index")?;
                let mut s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                if command == "restore_group" {
                    s.project.selected = s
                        .project
                        .groups
                        .get(index)
                        .ok_or("Group not found")?
                        .ids
                        .clone();
                } else {
                    let v = s.project.views.get(index).ok_or("View not found")?.clone();
                    s.project.filter = v.filter;
                    s.project.selected = v.selected;
                    s.project.camera = v.camera;
                    s.project.mode = v.mode;
                    s.project.scene = v.scene;
                }
                s.pick_restore = None;
                Ok(json!({"ok":true,"scene":s.project.scene}))
            }
            "scene_sync" | "view_set" => {
                let mut s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                if command == "view_set"
                    && args["globe_time"] == true
                    && args["globe_altitude"] == true
                {
                    return Err("Time Height and Altitude cannot both be enabled".into());
                }
                if command == "scene_sync" {
                    let scene: SceneState = arg(&args, "scene")?;
                    scene.validate()?;
                    s.project.scene = scene;
                } else {
                    let scene = &mut s.project.scene;
                    for (k, v) in args.as_object().unwrap() {
                        match k.as_str() {
                            "mode" if scene.mode != v.as_str().unwrap() => {
                                scene.mode = v.as_str().unwrap().into();
                                scene.cesium_camera = None;
                                scene.position = None;
                                scene.target = None;
                                scene.camera_up = None;
                            }
                            "time_height" => scene.time_height = v.as_f64(),
                            "time_altitude" => scene.time_altitude = v.as_bool().unwrap(),
                            "time_axis_anchor" => {
                                scene.time_axis_anchor = Some(arg(&args, "time_axis_anchor")?)
                            }
                            "show_grab_handles" => scene.show_grab_handles = v.as_bool(),
                            "playback_fade" => scene.playback_fade = v.as_bool(),
                            "playback_fade_amount" => {
                                scene.playback_fade_amount = v.as_u64().map(|v| v as u8)
                            }
                            "globe_time" => {
                                scene.globe_time = v.as_bool().unwrap();
                                if scene.globe_time {
                                    scene.globe_altitude = false;
                                }
                            }
                            "globe_altitude" => {
                                scene.globe_altitude = v.as_bool().unwrap();
                                if scene.globe_altitude {
                                    scene.globe_time = false;
                                }
                            }
                            "globe_time_scale" => scene.globe_time_scale = v.as_f64(),
                            "render_budget" => scene.render_budget = v.as_u64().map(|v| v as usize),
                            "entity_colors" => {
                                scene.entity_colors =
                                    serde_json::from_value(v.clone()).map_err(|e| e.to_string())?;
                            }
                            "layer_styles" => {
                                let styles: Option<BTreeMap<_, _>> = arg(&args, "layer_styles")?;
                                match styles {
                                    Some(styles) => {
                                        for (source, style) in styles {
                                            if let Some(style) = style {
                                                scene.layer_styles.insert(source, style);
                                            } else {
                                                scene.layer_styles.remove(&source);
                                            }
                                        }
                                    }
                                    None => scene.layer_styles.clear(),
                                }
                            }
                            "measurement" => scene.measurement = arg(&args, "measurement")?,
                            "chart" => patch_scene_option(&mut scene.chart, v)?,
                            "chart_presets" => {
                                scene.chart_presets =
                                    serde_json::from_value(v.clone()).map_err(|e| e.to_string())?;
                            }
                            "display" => {
                                let mut patch = v.clone();
                                if let Some(fields) = patch.as_object_mut() {
                                    for key in crate::display::LEGACY_SHOW_SHAPE_CENTER_KEYS {
                                        if let Some(legacy) = fields.remove(key) {
                                            fields.entry("show_shape_centers").or_insert(legacy);
                                        }
                                    }
                                }
                                patch_scene_option(&mut scene.display, &patch)?;
                            }
                            "focus" => scene.focus = v.as_f64(),
                            "bounds" => {
                                scene.bounds = Some(
                                    serde_json::from_value(v.clone()).map_err(|e| e.to_string())?,
                                )
                            }
                            "gis_table" => scene.gis_table = v.as_str().map(str::to_owned),
                            "table_open" => scene.table_open = v.as_bool().unwrap(),
                            "inspector_tab" => scene.inspector_tab = v.as_str().unwrap().into(),
                            "fit" if v.as_bool().unwrap() => {
                                scene.cesium_camera = None;
                                scene.position = None;
                                scene.target = None;
                                scene.camera_up = None;
                            }
                            _ => {}
                        }
                    }
                    if args.get("fit").and_then(Value::as_bool) == Some(true) {
                        scene.view_states.remove(&scene.mode);
                    }
                    if let Some(amount) = args["playback_fade_amount"].as_u64() {
                        scene.playback_fade = Some(amount > 0);
                    } else if let Some(enabled) = args["playback_fade"].as_bool() {
                        scene.playback_fade_amount = Some(if enabled { 50 } else { 0 });
                    }
                    scene.validate()?;
                }
                Ok(json!({"scene":s.project.scene}))
            }
            "batch" => {
                let ops = args["operations"].as_array().unwrap();
                let mut results = vec![];
                for op in ops {
                    let command = op["command"].as_str().unwrap();
                    let args = op.get("args").cloned().unwrap_or(json!({}));
                    crate::schema::validate(command, &args)?;
                    if crate::command::canonical_name(command) == "select_query"
                        && [
                            "config",
                            "chart_marks",
                            "pattern_scan_id",
                            "pattern_finding_id",
                        ]
                        .iter()
                        .any(|key| args.get(key).is_some())
                    {
                        return Err("INVALID_ARGUMENT: resolve chart or pattern evidence before starting a batch".into());
                    }
                    if !transactional(command)
                        || command == "batch"
                        || args.get("dry_run").is_some()
                        || args.get("expected_revision").is_some()
                        || args.get("idempotency_key").is_some()
                    {
                        return Err("Batch accepts workspace operations without nested controls; file I/O and history are excluded".into());
                    }
                    results.push(self.invoke_raw(command, args)?);
                    // A following operation may read SQLite membership (e.g. export_selected).
                    let mut state = self.state.lock().map_err(|_| "Workspace unavailable")?;
                    validate_context_budget(&state.project)?;
                    state.sync_selection()?;
                }
                Ok(json!({"results":results,"atomic":true}))
            }
            "save" => {
                let path: String = arg(&args, "path")?;
                if Path::new(&path).exists() && args["overwrite"] == false {
                    return Err("Output exists; use overwrite:true".into());
                }
                let files: Vec<PathBuf> = self
                    .terrain
                    .lock()
                    .map_err(|_| "Terrain unavailable")?
                    .as_ref()
                    .map(|c| c.resource_files())
                    .unwrap_or_default();
                let mut s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                if let Some(scene) = args.get("scene") {
                    let scene: SceneState =
                        serde_json::from_value(scene.clone()).map_err(|e| e.to_string())?;
                    scene.validate()?;
                    s.project.scene = scene;
                }
                s.project.workspace = Some(WorkspaceSettings {
                    preferences: s.preferences.clone(),
                    terrain_files: files,
                });
                let format = if (s.project.gis_layers.is_empty()
                    || Path::new(&path)
                        .extension()
                        .is_some_and(|e| e.eq_ignore_ascii_case("json")))
                    && s.store.count()? <= MAX_EVENTS
                    && s.store.payload_bytes()? <= 48 * 1024 * 1024
                    && !s
                        .store
                        .connection
                        .query_row(
                            "SELECT EXISTS(SELECT 1 FROM meta WHERE key GLOB 'analytics:*')",
                            [],
                            |r| r.get::<_, bool>(0),
                        )
                        .map_err(|e| e.to_string())?
                {
                    let p = s.store.materialize(s.project.clone())?;
                    match project::save(Path::new(&path), &p) {
                        Ok(()) => {
                            if Path::new(&path)
                                .extension()
                                .is_some_and(|e| e.eq_ignore_ascii_case("json"))
                            {
                                "json_v7"
                            } else {
                                "zip_v7"
                            }
                        }
                        Err(e)
                            if !Path::new(&path)
                                .extension()
                                .is_some_and(|e| e.eq_ignore_ascii_case("json"))
                                && e.contains("64 MiB") =>
                        {
                            s.store.save_as(Path::new(&path), &s.project)?;
                            "sqlite_v3"
                        }
                        Err(e) => return Err(e),
                    }
                } else {
                    if Path::new(&path)
                        .extension()
                        .is_some_and(|e| e.eq_ignore_ascii_case("json"))
                    {
                        return Err(
                            "Large workspaces and saved analyses require the .timescope database format".into()
                        );
                    }
                    s.store.save_as(Path::new(&path), &s.project)?;
                    "sqlite_v3"
                };
                Ok(json!({"saved":path,"format":format}))
            }
            "open" => self.load_workspace(Path::new(&arg::<String>(&args, "path")?)),
            "export" => {
                let path: String = arg(&args, "path")?;
                let sidecar = format!("{path}.attribution.json");
                if (Path::new(&path).exists() || Path::new(&sidecar).exists())
                    && args["overwrite"] == false
                {
                    return Err("Output exists; use overwrite:true".into());
                }
                let s = self.state.lock().map_err(|_| "Workspace unavailable")?;
                let f = match args["scope"].as_str() {
                    Some("all") => Filter::default(),
                    Some("filtered") => s.project.filter.clone(),
                    Some("selected") => Filter {
                        selected_only: true,
                        ..Filter::default()
                    },
                    Some(_) => return Err("INVALID_ARGUMENT: unknown CSV scope".into()),
                    None => {
                        // Keep existing CLI and automation requests scoped to visible rows.
                        let mut filter = s.project.filter.clone();
                        filter.selected_only |= args["selected_only"]
                            .as_bool()
                            .unwrap_or(!s.project.selected.is_empty());
                        filter
                    }
                };
                let table = s.store.ordered(&f, None, "id", false)?;
                let mut q = s
                    .store
                    .connection
                    .prepare(&format!(
                        "SELECT e.payload FROM {table} o JOIN events e ON e.r=o.r ORDER BY o.pos"
                    ))
                    .map_err(|e| e.to_string())?;
                let rows = q
                    .query_map([], |r| r.get::<_, String>(0))
                    .map_err(|e| e.to_string())?;
                let events = rows.map(|row| {
                    row.map_err(|e| e.to_string()).and_then(|text| {
                        serde_json::from_str::<Event>(&text).map_err(|e| e.to_string())
                    })
                });
                let (count, attribution) = project::export_csv_attributed(
                    Path::new(&path),
                    events,
                    s.store.export_columns()?,
                    &s.project.provenance,
                )?;
                Ok(json!({"exported":count,"path":path,"attribution":attribution}))
            }
            "coordinates" => {
                let coordinate: coordinates::Coordinate = arg(&args, "coordinate")?;
                serde_json::to_value(coordinates::convert(coordinate)?).map_err(|e| e.to_string())
            }
            "basemap_resource" => serde_json::to_value(crate::basemap::resource(
                &self.maps,
                &arg::<String>(&args, "url")?,
            )?)
            .map_err(|e| e.to_string()),
            "wmts_servers" => {
                if let Some(settings) = args.get("settings") {
                    let library: crate::map_servers::Library =
                        serde_json::from_value(settings.clone()).map_err(|e| e.to_string())?;
                    crate::map_servers::write(&self.data_dir, &library)?;
                }
                serde_json::to_value(crate::map_servers::Catalog {
                    servers: crate::map_servers::read(&self.data_dir)?.servers,
                    presets: crate::map_servers::presets(),
                })
                .map_err(|e| e.to_string())
            }
            "preferences" => {
                let preferences = if let Some(updates) = args.get("preferences") {
                    self.update_preferences(updates.clone(), false)?
                } else {
                    self.state
                        .lock()
                        .map_err(|_| "Workspace unavailable")?
                        .preferences
                        .clone()
                };
                serde_json::to_value(preferences).map_err(|e| e.to_string())
            }
            "wmts_auth_status" => crate::wmts_auth::status(&self.maps.auth),
            "wmts_auth_set" => {
                self.maps.auth.set(arg(&args, "profile")?, true)?;
                self.maps.reset_authentication()?;
                self.capabilities
                    .lock()
                    .map_err(|_| "Map metadata unavailable")?
                    .clear();
                crate::wmts_auth::status(&self.maps.auth)
            }
            "wmts_auth_remove" => {
                self.maps.auth.remove(&arg::<String>(&args, "origin")?)?;
                self.maps.reset_authentication()?;
                self.capabilities
                    .lock()
                    .map_err(|_| "Map metadata unavailable")?
                    .clear();
                crate::wmts_auth::status(&self.maps.auth)
            }
            "wmts_auth_reset" => {
                self.maps.reset_authentication()?;
                self.capabilities
                    .lock()
                    .map_err(|_| "Map metadata unavailable")?
                    .clear();
                Ok(
                    json!({"reset":true,"note":"Native TLS session closed and automatic identity cache namespace rotated. Previously cached imagery remains separate on disk."}),
                )
            }
            "wmts_access" => {
                if let Some(value) = args.get("settings") {
                    let mut merged = serde_json::to_value(self.maps.access_settings()?)
                        .map_err(|e| e.to_string())?;
                    for (key, value) in value.as_object().ok_or("Invalid WMTS settings")? {
                        merged[key] = value.clone();
                    }
                    let settings: crate::wmts::AccessSettings =
                        serde_json::from_value(merged).map_err(|e| e.to_string())?;
                    self.maps.set_access_settings(settings)?;
                }
                self.maps.cache_info()
            }
            "wmts_cache_clear" => {
                self.maps.clear_cache()?;
                self.capabilities
                    .lock()
                    .map_err(|_| "Map metadata unavailable")?
                    .clear();
                self.maps.cache_info()
            }
            "wmts_capabilities" => {
                let url: String = arg(&args, "url")?;
                let c = self.refresh_wmts_capabilities(&url)?;
                serde_json::to_value(&*c).map_err(|e| e.to_string())
            }
            "map_rasters" => {
                let config: MapConfig = arg(&args, "config")?;
                let bounds: [f64; 4] = arg(&args, "bounds")?;
                let pixels = args["target_pixels"].as_u64().unwrap_or(768) as u32;
                serde_json::to_value(crate::map_services::rasters(
                    &self.maps, &config, bounds, pixels,
                )?)
                .map_err(|e| e.to_string())
            }
            "wmts_plan" | "wmts_plan_page" | "wmts_rasters" => {
                let config: MapConfig = arg(&args, "config")?;
                let bounds: [f64; 4] = arg(&args, "bounds")?;
                let preferred = args["level"].as_u64().map(|v| v as usize);
                let cached = self
                    .capabilities
                    .lock()
                    .map_err(|_| "Map metadata unavailable")?
                    .get(&self.maps.metadata_key(&config.url)?)
                    .cloned();
                let c = if let Some(c) = cached {
                    c
                } else {
                    self.refresh_wmts_capabilities(&config.url)?
                };
                let offset = args["offset"].as_u64().unwrap_or(0);
                let limit = args["limit"].as_u64().unwrap_or(16) as usize;
                let pixels = args["target_pixels"].as_f64().unwrap_or(1400.);
                if command == "wmts_plan_page" {
                    serde_json::to_value(crate::wmts::plan_page(
                        &c, &config, bounds, preferred, offset, limit, pixels,
                    )?)
                    .map_err(|e| e.to_string())
                } else if command == "wmts_plan" {
                    serde_json::to_value(crate::wmts::plan(&c, &config, bounds, preferred)?)
                        .map_err(|e| e.to_string())
                } else {
                    serde_json::to_value(
                        self.maps
                            .rasters_page(&c, &config, bounds, preferred, offset, limit, pixels)?,
                    )
                    .map_err(|e| e.to_string())
                }
            }
            "terrain_load" | "terrain_unload" => {
                let path = if command == "terrain_load" {
                    args["path"].clone()
                } else {
                    Value::Null
                };
                let mut updates = json!({"terrain_path":path,"terrain_builtin":false});
                if command == "terrain_load"
                    && self
                        .state
                        .lock()
                        .map_err(|_| "Workspace unavailable")?
                        .preferences
                        .terrain_builtin
                {
                    updates["terrain_vertical_datum"] = json!("unresolved-msl");
                }
                self.update_preferences(updates, command == "terrain_load")?;
                if command == "terrain_load" {
                    self.invoke_raw("terrain_info", json!({}))
                } else {
                    Ok(json!({"ok":true}))
                }
            }
            "terrain_info" => {
                let guard = self.terrain.lock().map_err(|_| "Terrain unavailable")?;
                Ok(guard
                    .as_ref()
                    .map(|c| json!({"tiles":c.tiles,"bounds":c.bounds()}))
                    .unwrap_or(Value::Null))
            }
            "terrain_mesh" => {
                let bounds: [f64; 4] = arg(&args, "bounds")?;
                let resolution = args["resolution"].as_u64().unwrap_or(129) as usize;
                let mut terrain = self.terrain.lock().map_err(|_| "Terrain unavailable")?;
                let catalog = terrain.as_mut().ok_or("Load DTED first")?;
                let hits = catalog.mesh_cache_hits();
                let mesh = catalog.mesh_cached(bounds, resolution)?;
                let cache_hit = catalog.mesh_cache_hits() != hits;
                let mut value = serde_json::to_value(mesh).map_err(|e| e.to_string())?;
                value["cache_hit"] = json!(cache_hit);
                if cache_hit {
                    value["decoded_tiles"] = json!(0);
                }
                Ok(value)
            }
            "terrain_sample" => {
                let latitude: f64 = arg(&args, "latitude")?;
                let longitude: f64 = arg(&args, "longitude")?;
                if !latitude.is_finite() || !longitude.is_finite() {
                    return Err("Invalid coordinates".into());
                }
                let coordinates: Option<Vec<[f64; 2]>> = args
                    .get("coordinates")
                    .map(|v| serde_json::from_value(v.clone()).map_err(|e| e.to_string()))
                    .transpose()?;
                if coordinates.as_ref().is_some_and(|points| {
                    points.iter().any(|[lon, lat]| {
                        !lon.is_finite()
                            || !lat.is_finite()
                            || !(-180.0..=180.0).contains(lon)
                            || !(-90.0..=90.0).contains(lat)
                    })
                }) {
                    return Err("INVALID_ARGUMENT: invalid terrain sample coordinates".into());
                }
                let mut terrain = self.terrain.lock().map_err(|_| "Terrain unavailable")?;
                let catalog = terrain.as_mut().ok_or("Load DTED first")?;
                let value = catalog.sample(latitude, longitude)?;
                let elevations = coordinates
                    .map(|points| {
                        points
                            .iter()
                            .enumerate()
                            .map(|(i, [lon, lat])| {
                                if i % 1024 == 0 {
                                    crate::operation::check()?;
                                }
                                catalog.sample(*lat, *lon)
                            })
                            .collect::<Result<Vec<_>, String>>()
                    })
                    .transpose()?;
                drop(terrain);
                let builtin = self
                    .state
                    .lock()
                    .map_err(|_| "Workspace unavailable")?
                    .preferences
                    .terrain_builtin;
                let mut result = json!({"elevation_m":value,"datum":if builtin { "EGM96 MSL" } else { "DTED MSL" }});
                if let Some(elevations) = elevations {
                    result["elevations_m"] = json!(elevations);
                }
                Ok(result)
            }
            _ => Err(format!("Unknown engine command: {command}")),
        }
    }
}
pub fn default_data_dir() -> PathBuf {
    crate::platform::default_data_dir()
}

mod gis;
