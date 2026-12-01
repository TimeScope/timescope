mod support;
use chronoscope::{
    engine::Engine,
    project::{Project, SceneState},
};
use serde_json::json;
#[test]
fn zero_height_and_fade_choice_roundtrip_through_engine_views_and_workspace() {
    let dir = tempfile::tempdir().unwrap();
    let e = Engine::new(
        Project::new(chronoscope::demo::dataset()),
        dir.path().join("profile"),
    )
    .unwrap();
    e.invoke("view_set", json!({"time_height":0,"playback_fade":false}))
        .unwrap();
    let scene = e.invoke("snapshot", json!({})).unwrap()["scene"].clone();
    assert_eq!(scene["time_height"], 0.0);
    assert_eq!(scene["playback_fade"], false);
    e.invoke(
        "save_view",
        json!({"name":"Persistent playback","scene":scene}),
    )
    .unwrap();
    e.invoke("view_set", json!({"time_height":2.8,"playback_fade":true}))
        .unwrap();
    e.invoke("restore_view", json!({"index":0})).unwrap();
    let file = dir.path().join("playback.chronoscope");
    e.invoke("save", json!({"path":file})).unwrap();
    e.invoke("open", json!({"path":file})).unwrap();
    let restored = e.invoke("snapshot", json!({})).unwrap();
    assert_eq!(restored["scene"]["time_height"], 0.0);
    assert_eq!(restored["scene"]["playback_fade"], false);
}
#[test]
fn legacy_scenes_default_to_fading_and_height_validation_stays_bounded() {
    let old: SceneState = serde_json::from_value(json!({})).unwrap();
    assert!(old.playback_fade.unwrap_or(true));
    for height in [0.0, 0.1, 1.2, 2.8, 5.0] {
        let s: SceneState = serde_json::from_value(json!({"time_height":height})).unwrap();
        s.validate().unwrap();
    }
    for height in [-0.1, 5.1] {
        let s: SceneState = serde_json::from_value(json!({"time_height":height})).unwrap();
        assert!(s.validate().is_err());
    }
    let dir = tempfile::tempdir().unwrap();
    let e = support::demo_engine(dir.path());
    assert!(e
        .invoke("view_set", json!({"playback_fade":"false"}))
        .is_err());
    assert!(e.invoke("view_set", json!({"time_height":-0.1})).is_err());
}

#[test]
fn agent_playback_configuration_exposes_fade() {
    let schema = chronoscope::schema::command_schema("view_playback").unwrap();
    let text = serde_json::to_string(&schema).unwrap();
    assert!(text.contains("fade"));
    assert!(text.contains("fade_amount"));
    assert_eq!(
        chronoscope::schema::domain_output_schema("view_playback")["properties"]["fade"]["type"],
        "boolean"
    );
    assert!(chronoscope::schema::validate(
        "view_playback",
        &json!({"action":"configure","fade":false})
    )
    .is_ok());
    for amount in [0, 1, 50, 100] {
        assert!(chronoscope::schema::validate(
            "view_playback",
            &json!({"action":"configure","fade_amount":amount})
        )
        .is_ok());
    }
    for amount in [json!(-1), json!(101), json!(0.5), json!("50")] {
        assert!(chronoscope::schema::validate(
            "view_playback",
            &json!({"action":"configure","fade_amount":amount})
        )
        .is_err());
    }
}

#[test]
fn fade_amount_roundtrips_saved_views_and_legacy_controls_without_changing_events() {
    let dir = tempfile::tempdir().unwrap();
    let e = Engine::new(
        Project::new(chronoscope::demo::dataset()),
        dir.path().join("profile"),
    )
    .unwrap();
    let before = e.invoke("events", json!({"limit":1000})).unwrap();
    e.invoke("view_set", json!({"playback_fade_amount":100}))
        .unwrap();
    let scene = e.invoke("snapshot", json!({"compact":true})).unwrap()["scene"].clone();
    assert_eq!(scene["playback_fade_amount"], 100);
    assert_eq!(scene["playback_fade"], true);
    e.invoke(
        "save_view",
        json!({"name":"Recent positions","scene":scene}),
    )
    .unwrap();
    let file = dir.path().join("fade.chronoscope");
    e.invoke("save", json!({"path":file})).unwrap();
    e.invoke("view_set", json!({"playback_fade":false}))
        .unwrap();
    let off = e.invoke("snapshot", json!({"compact":true})).unwrap()["scene"].clone();
    assert_eq!(off["playback_fade_amount"], 0);
    assert_eq!(off["playback_fade"], false);
    e.invoke("view_set", json!({"playback_fade":true})).unwrap();
    assert_eq!(
        e.invoke("snapshot", json!({"compact":true})).unwrap()["scene"]["playback_fade_amount"],
        50
    );
    e.invoke("open", json!({"path":file})).unwrap();
    let restored = e.invoke("restore_view", json!({"index":0})).unwrap();
    assert_eq!(restored["scene"]["playback_fade_amount"], 100);
    assert_eq!(
        e.invoke("events", json!({"limit":1000})).unwrap()["events"],
        before["events"]
    );
    for amount in [json!(-1), json!(101), json!(2.5), json!("high")] {
        assert!(e
            .invoke("view_set", json!({"playback_fade_amount":amount}))
            .is_err());
    }
}

#[test]
fn display_preferences_default_to_system_and_preserve_explicit_legacy_choices() {
    use chronoscope::engine::Preferences;
    let defaults = Preferences::default();
    assert_eq!(defaults.theme, "system");
    assert_eq!(defaults.date_format, "system");
    assert_eq!(defaults.time_format, "system");
    let legacy: Preferences = serde_json::from_value(json!({"theme":"dark"})).unwrap();
    assert_eq!(legacy.theme, "dark");
    assert!(!legacy.liquid_glass);
    assert_eq!(legacy.date_format, "system");
    legacy.validate().unwrap();
}

#[test]
fn liquid_glass_is_opt_in_and_follows_the_local_profile_across_documents_and_restarts() {
    let dir = tempfile::tempdir().unwrap();
    let profile = dir.path().join("profile");
    let engine = support::demo_engine(&profile);
    assert_eq!(
        engine.invoke("preferences", json!({})).unwrap()["liquid_glass"],
        false
    );
    let classic = dir.path().join("classic.timescope");
    let glass = dir.path().join("glass.timescope");
    engine.invoke("save", json!({"path": classic})).unwrap();
    engine
        .invoke("preferences", json!({"preferences":{"liquid_glass":true}}))
        .unwrap();
    engine.invoke("save", json!({"path": glass})).unwrap();
    engine.invoke("open", json!({"path": classic})).unwrap();
    assert_eq!(
        engine.invoke("snapshot", json!({"compact":true})).unwrap()["preferences"]["liquid_glass"],
        true
    );
    drop(engine);

    let reopened = support::demo_engine(&profile);
    let prefs = reopened
        .invoke("preferences", json!({"preferences":{"theme":"light"}}))
        .unwrap();
    assert_eq!(prefs["liquid_glass"], true);
    reopened
        .invoke("preferences", json!({"preferences":{"liquid_glass":false}}))
        .unwrap();
    reopened.invoke("open", json!({"path": glass})).unwrap();
    assert_eq!(
        reopened.invoke("preferences", json!({})).unwrap()["liquid_glass"],
        false
    );
    drop(reopened);
    assert_eq!(
        support::demo_engine(&profile)
            .invoke("preferences", json!({}))
            .unwrap()["liquid_glass"],
        false
    );
}

#[test]
fn display_formats_persist_without_changing_event_times_and_reject_unknown_formats() {
    let dir = tempfile::tempdir().unwrap();
    let engine = support::demo_engine(dir.path());
    let before = engine
        .invoke("query", json!({"limit":3,"fields":["id","time"]}))
        .unwrap();
    for date in [
        "system",
        "iso",
        "mdy",
        "mdy-short",
        "dmy",
        "dmy-short",
        "dmy-dots",
        "dmy-long",
        "mdy-long",
    ] {
        engine
            .invoke(
                "preferences",
                json!({"preferences":{"date_format":date,"time_format":"12h-seconds"}}),
            )
            .unwrap();
    }
    assert!(engine
        .invoke(
            "preferences",
            json!({"preferences":{"date_format":"unknown"}})
        )
        .is_err());
    assert!(engine
        .invoke(
            "preferences",
            json!({"preferences":{"time_format":"unknown"}})
        )
        .is_err());
    let after = engine
        .invoke("query", json!({"limit":3,"fields":["id","time"]}))
        .unwrap();
    assert_eq!(before["events"], after["events"]);
    drop(engine);
    let reopened = support::demo_engine(dir.path());
    let preferences = reopened.invoke("preferences", json!({})).unwrap();
    assert_eq!(preferences["date_format"], "mdy-long");
    assert_eq!(preferences["time_format"], "12h-seconds");
}
