#[path = "support/recovery.rs"]
mod recovery;
mod support;
use serde_json::json;
use std::path::PathBuf;
use timescope::{engine::Engine, model::Dataset, project::Project};
#[test]
fn automatic_copies_preserve_rows_context_and_reuse_one_document_path() {
    let dir = tempfile::tempdir().unwrap();
    let e = support::demo_engine(dir.path());
    assert_eq!(
        e.invoke("preferences", json!({})).unwrap()["auto_save_unsaved"],
        true
    );
    e.invoke(
        "edit",
        json!({"id":"1","changes":{"note":"automatically saved"}}),
    )
    .unwrap();
    e.invoke("select", json!({"ids":["1","2"]})).unwrap();
    e.invoke(
        "view_set",
        json!({"display":{"show_tracks":false,"show_trails":false}}),
    )
    .unwrap();
    let status = e.invoke("autosave_unsaved", json!({})).unwrap();
    let path = PathBuf::from(status["autosave_path"].as_str().unwrap());
    assert!(path.starts_with(dir.path().join("Documents/Autosaved")));
    assert_eq!(status["source"], serde_json::Value::Null);
    assert_eq!(status["autosave_revision"], status["revision"]);
    assert_eq!(
        e.invoke("autosave_unsaved", json!({})).unwrap()["autosave_path"],
        status["autosave_path"]
    );
    let reopened = Engine::from_path(&path, dir.path().join("reopen"), None).unwrap();
    assert_eq!(
        reopened.invoke("events", json!({"id":"1"})).unwrap()["events"][0]["note"],
        "automatically saved"
    );
    let snapshot = reopened.invoke("snapshot", json!({})).unwrap();
    assert_eq!(snapshot["selected_count"], 2);
    assert_eq!(snapshot["scene"]["display"]["show_tracks"], false);
    assert_eq!(snapshot["scene"]["display"]["show_trails"], false);
    e.invoke("edit", json!({"id":"1","changes":{"note":"latest copy"}}))
        .unwrap();
    let updated = e.invoke("autosave_unsaved", json!({})).unwrap();
    assert_eq!(updated["autosave_path"], status["autosave_path"]);
    let latest = Engine::from_path(&path, dir.path().join("latest"), None).unwrap();
    assert_eq!(
        latest.invoke("events", json!({"id":"1"})).unwrap()["events"][0]["note"],
        "latest copy"
    );
    e.invoke("demo", json!({})).unwrap();
    assert_ne!(
        e.invoke("autosave_unsaved", json!({})).unwrap()["autosave_path"],
        status["autosave_path"]
    );
}
#[test]
fn recovery_preserves_the_source_but_isolates_autosaves_and_pending_imports() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("recovered.timescope");
    recovery::crash_demo_session(
        dir.path(),
        &[
            ("save", json!({"path":source})),
            ("edit", json!({"id":"1","changes":{"note":"recovered"}})),
            ("recovery_checkpoint", json!({})),
        ],
    );
    let e = support::demo_engine(dir.path());
    let records = e.recovery_list().unwrap();
    e.invoke("edit", json!({"id":"1","changes":{"note":"active"}}))
        .unwrap();
    let original = e.invoke("autosave_unsaved", json!({})).unwrap();
    let first = PathBuf::from(original["autosave_path"].as_str().unwrap());
    let bytes = std::fs::read(&first).unwrap();
    let path = dir.path().join("old.csv");
    std::fs::write(&path, "entity,timestamp\nA,2026-01-01\n").unwrap();
    let preview = e.invoke("import_preview", json!({"path":path})).unwrap();
    e.invoke(
        "recovery_restore",
        json!({"id":records["checkpoints"][0]["id"]}),
    )
    .unwrap();
    // A session client may submit the old ticket without an expected workspace.
    let before = e.invoke("snapshot", json!({"compact":true})).unwrap();
    let error = e
        .invoke(
            "import_commit",
            json!({"import_id":preview["import_id"],"append":true}),
        )
        .unwrap_err();
    assert!(error.contains("expired"), "{error}");
    assert_eq!(
        e.invoke("snapshot", json!({"compact":true})).unwrap(),
        before
    );

    let restored = e.invoke("autosave_unsaved", json!({})).unwrap();
    assert_eq!(restored["source"], json!(source));
    assert_ne!(restored["autosave_path"], original["autosave_path"]);
    assert_eq!(std::fs::read(first).unwrap(), bytes);
    let second = PathBuf::from(restored["autosave_path"].as_str().unwrap());
    let copy = Engine::from_path(&second, dir.path().join("reopen"), None).unwrap();
    assert_eq!(
        copy.invoke("events", json!({"id":"1"})).unwrap()["events"][0]["note"],
        "recovered"
    );
}

#[test]
fn disabled_preference_is_global_and_original_documents_are_never_overwritten() {
    let dir = tempfile::tempdir().unwrap();
    let e = support::demo_engine(dir.path());
    let original = dir.path().join("original.chronoscope");
    e.invoke("save", json!({"path":original})).unwrap();
    let bytes = std::fs::read(&original).unwrap();
    e.invoke("edit", json!({"id":"1","changes":{"note":"new version"}}))
        .unwrap();
    e.invoke("autosave_unsaved", json!({})).unwrap();
    assert_eq!(std::fs::read(&original).unwrap(), bytes);
    e.invoke(
        "preferences",
        json!({"preferences":{"auto_save_unsaved":false}}),
    )
    .unwrap();
    e.invoke("open", json!({"path":original})).unwrap();
    assert_eq!(
        e.invoke("preferences", json!({})).unwrap()["auto_save_unsaved"],
        false
    );
    e.invoke("edit", json!({"id":"1","changes":{"note":"manual mode"}}))
        .unwrap();
    assert_eq!(
        e.invoke("autosave_unsaved", json!({})).unwrap()["autosave_path"],
        serde_json::Value::Null
    );
}
#[test]
fn abandoned_checkpoints_become_documents_without_replacing_the_active_workspace() {
    let dir = tempfile::tempdir().unwrap();
    recovery::crash_demo_session(
        dir.path(),
        &[
            ("edit", json!({"id":"1","changes":{"note":"crashed work"}})),
            ("recovery_checkpoint", json!({})),
        ],
    );
    let e = Engine::new(Project::new(Dataset::default()), dir.path().into()).unwrap();
    let before = e.invoke("snapshot", json!({})).unwrap();
    let archived = e.invoke("recovery_archive", json!({})).unwrap();
    assert_eq!(archived["errors"], json!([]));
    assert_eq!(archived["archived"].as_array().unwrap().len(), 1);
    assert_eq!(e.invoke("snapshot", json!({})).unwrap(), before);
    assert_eq!(
        e.invoke("recovery_list", json!({})).unwrap()["checkpoints"],
        json!([])
    );
    let reopened = Engine::from_path(
        std::path::Path::new(archived["archived"][0].as_str().unwrap()),
        dir.path().join("reopened"),
        None,
    )
    .unwrap();
    assert_eq!(
        reopened.invoke("events", json!({"id":"1"})).unwrap()["events"][0]["note"],
        "crashed work"
    );
    assert_eq!(
        e.invoke("recovery_archive", json!({})).unwrap()["archived"],
        json!([])
    );
}
#[test]
fn saving_failure_retains_crash_protection_and_active_sessions_are_excluded() {
    let dir = tempfile::tempdir().unwrap();
    let e = support::demo_engine(dir.path());
    e.invoke("edit", json!({"id":"1","changes":{"note":"keep me"}}))
        .unwrap();
    std::fs::create_dir(dir.path().join("Documents")).unwrap();
    std::fs::write(dir.path().join("Documents/Autosaved"), "blocked directory").unwrap();
    assert!(e.invoke("autosave_unsaved", json!({})).is_err());
    assert_eq!(
        e.invoke("workspace_status", json!({})).unwrap()["dirty"],
        true
    );
    let other = support::demo_engine(dir.path());
    assert_eq!(
        other.invoke("recovery_archive", json!({})).unwrap()["archived"],
        json!([])
    );
    assert!(std::fs::read_dir(dir.path())
        .unwrap()
        .flatten()
        .any(|e| e.file_name().to_string_lossy().starts_with("recovery-")));
    let defaults: timescope::display::DisplayOptions = serde_json::from_value(json!({})).unwrap();
    assert!(defaults.show_tracks && defaults.show_trails);
    let tools = timescope::mcp::tools();
    for (name, readonly) in [
        ("timescope_workspace_status", true),
        ("timescope_recovery_checkpoint", false),
        ("timescope_preferences", false),
    ] {
        let tool = tools.iter().find(|tool| tool["name"] == name).unwrap();
        assert_eq!(tool["annotations"]["readOnlyHint"], readonly);
        assert_eq!(tool["annotations"]["idempotentHint"], readonly);
    }
    let names = tools
        .into_iter()
        .map(|t| t["name"].as_str().unwrap().to_owned())
        .collect::<Vec<_>>();
    assert!(!names
        .iter()
        .any(|n| n == "timescope_autosave_unsaved" || n == "timescope_recovery_archive"));
}
