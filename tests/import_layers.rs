use serde_json::{json, Value};
use timescope::{engine::Engine, project::Project};
fn import(engine: &Engine, path: &std::path::Path, target: Option<&str>) -> Value {
    let preview = engine
        .invoke("import_preview", json!({"path":path}))
        .unwrap();
    let mut args = json!({"import_id":preview["import_id"],"mapping":preview["sheets"][0]["mapping"],"append":target.is_some()});
    if let Some(target) = target {
        args["target_source"] = json!(target);
    }
    engine.invoke("import_commit", args).unwrap()
}
#[test]
fn merge_import_retains_one_layer_original_file_rows_and_undo() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::new(Project::empty(), dir.path().into()).unwrap();
    let first = dir.path().join("first.csv");
    let second = dir.path().join("second.csv");
    std::fs::write(
        &first,
        "entity,time,latitude,longitude\nA,2026-10-31T12:00:00Z,40,-73\n",
    )
    .unwrap();
    let mut csv = String::from("entity,time,latitude,longitude,chronoscope_original_source\n");
    for i in 0..1100 {
        csv.push_str(&format!("B,2026-10-31T12:00:00Z,41,-74,user value {i}\n"));
    }
    std::fs::write(&second, csv).unwrap();
    import(&engine, &first, None);
    let snap = engine.invoke("snapshot", json!({})).unwrap();
    let target = snap["layers"][0]["source"].as_str().unwrap();
    import(&engine, &second, Some(target));
    let snap = engine.invoke("snapshot", json!({})).unwrap();
    assert_eq!(snap["count"], 1101);
    assert_eq!(snap["layers"].as_array().unwrap().len(), 1);
    let events = engine
        .invoke("query", json!({"offset":1099,"limit":2}))
        .unwrap();
    for row in events["events"].as_array().unwrap() {
        assert_eq!(row["source"], target);
        assert_eq!(
            row["attrs"]["chronoscope_original_source"],
            "second.csv / CSV"
        );
        assert!(row["attrs"]["chronoscope_original_source_attribute"]
            .as_str()
            .unwrap()
            .starts_with("user value"));
        assert!(row["source_row"].as_u64().unwrap() > 1000);
    }
    engine.invoke("undo", json!({})).unwrap();
    assert_eq!(engine.invoke("snapshot", json!({})).unwrap()["count"], 1);
    engine.invoke("redo", json!({})).unwrap();
    assert_eq!(engine.invoke("snapshot", json!({})).unwrap()["count"], 1101);
}
#[test]
fn merge_requires_append_and_an_existing_layer() {
    let dir = tempfile::tempdir().unwrap();
    let e = Engine::new(Project::empty(), dir.path().into()).unwrap();
    let file = dir.path().join("new.csv");
    std::fs::write(&file, "time,latitude,longitude\n2026-10-31,40,-73\n").unwrap();
    let p = e.invoke("import_preview", json!({"path":file})).unwrap();
    for append in [false, true] {
        assert!(e
            .invoke(
                "import_commit",
                json!({"import_id":p["import_id"],"append":append,"target_source":"missing"})
            )
            .is_err());
        assert_eq!(e.invoke("snapshot", json!({})).unwrap()["count"], 0);
    }
}

// A reviewed batch follows only the identity returned by its own commit.
fn append_queue(engine: &Engine, files: &[(&std::path::Path, usize)]) {
    let mut prior =
        engine.invoke("snapshot", json!({"compact":true})).unwrap()["workspace_id"].clone();
    for &(path, expected_count) in files {
        let preview = engine
            .invoke(
                "import_preview",
                json!({"path":path,"expected_workspace":prior}),
            )
            .unwrap();
        let result = engine
            .invoke(
                "import_commit",
                json!({"import_id":preview["import_id"],"append":true,"expected_workspace":prior}),
            )
            .unwrap();
        let snapshot = engine.invoke("snapshot", json!({"compact":true})).unwrap();
        assert_eq!(result["workspace_id"], snapshot["workspace_id"]);
        assert_ne!(result["workspace_id"], prior);
        assert_eq!(snapshot["count"], expected_count);
        assert!(engine
            .invoke(
                "import_preview",
                json!({"path":path,"expected_workspace":prior})
            )
            .is_err());
        prior = result["workspace_id"].clone();
    }
}

#[test]
fn export_selected_events_copies_complete_rows_from_one_layer_and_is_undoable() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("zones.csv");
    std::fs::write(
        &file,
        concat!(
            "entity,time,geometry,value,owner\n",
            "A,2026-10-31T12:00:00Z,\"POLYGON((-73 40,-72 40,-72 41,-73 40))\",42,First\n",
            "B,2026-10-31T13:00:00Z,\"LINESTRING(-74 41,-75 42)\",6,Second\n",
        ),
    )
    .unwrap();
    let other = dir.path().join("other.csv");
    std::fs::write(
        &other,
        "entity,time,latitude,longitude\nC,2026-10-31T12:00:00Z,40,-73\n",
    )
    .unwrap();
    let e = Engine::new(Project::empty(), dir.path().into()).unwrap();
    append_queue(&e, &[(&file, 2), (&other, 3)]);
    let all = e.invoke("query", json!({"apply_filter":false})).unwrap();
    let rows = all["events"].as_array().unwrap();
    let original = rows.iter().find(|row| row["entity"] == "A").unwrap();
    assert!(original["geometry_wkt"]
        .as_str()
        .unwrap()
        .starts_with("POLYGON"));
    let unrelated = rows.iter().find(|row| row["entity"] == "C").unwrap();
    let source = original["source"].as_str().unwrap();
    let command = json!({"kind":"events","layer":source});
    assert!(e.invoke("export_selected", command.clone()).is_err());
    e.invoke("select", json!({"ids":[original["id"], unrelated["id"]]}))
        .unwrap();
    e.invoke("filter", json!({"filter":{"hidden_sources":[source]}}))
        .unwrap();

    let result = e.invoke("export_selected", command.clone()).unwrap();
    timescope::schema::validate_output("export_selected", &result).unwrap();
    let name = result["name"].as_str().unwrap();
    assert_eq!(result["count"], 1);
    let query = |engine: &Engine| {
        engine
            .invoke("query", json!({"source":name,"apply_filter":false}))
            .unwrap()
    };
    let rows = query(&e);
    let copy = &rows["events"][0];
    assert_eq!(rows["count"], 1);
    assert_ne!(copy["id"], original["id"]);
    let mut expected = original.clone();
    expected["id"] = copy["id"].clone();
    expected["source"] = json!(name);
    assert_eq!(*copy, expected);
    let snap = e.invoke("snapshot", json!({})).unwrap();
    assert_eq!(snap["selected_count"], 2);
    assert_eq!(snap["selected_sources"][source], 1);
    e.invoke("undo", json!({})).unwrap();
    assert_eq!(query(&e)["count"], 0);
    e.invoke("redo", json!({})).unwrap();
    assert_eq!(query(&e)["events"][0], *copy);

    let duplicate = e.invoke("export_selected", command).unwrap();
    assert_ne!(duplicate["name"], name);
    assert_eq!(duplicate["count"], 1);
    let workspace = dir.path().join("selection.timescope");
    e.invoke("save", json!({"path":workspace})).unwrap();
    let reopened = Engine::new(Project::empty(), dir.path().join("reopened")).unwrap();
    reopened.invoke("open", json!({"path":workspace})).unwrap();
    assert_eq!(query(&reopened)["events"][0], *copy);
}

#[test]
fn batch_exports_the_selection_restored_by_the_preceding_operation() {
    let dir = tempfile::tempdir().unwrap();
    let mut data = timescope::demo::dataset();
    data.events.retain(|event| event.id <= 2);
    for event in &mut data.events {
        event.source = "original".into();
        event.label = format!("Row {}", event.id);
    }
    let e = Engine::new(Project::new(data), dir.path().into()).unwrap();
    for kind in ["group", "view"] {
        e.invoke("select", json!({"ids":["1"]})).unwrap();
        e.invoke(&format!("save_{kind}"), json!({"name":"first"}))
            .unwrap();
        e.invoke("select", json!({"ids":["2"]})).unwrap();
        let batch = json!({"operations":[
            {"command":format!("restore_{kind}"),"args":{"index":0}},
            {"command":"export_selected","args":{"kind":"events","layer":"original"}}
        ]});
        let result = e.invoke("batch", batch).unwrap();
        let copy = e
            .invoke("query", json!({"source":result["results"][1]["name"]}))
            .unwrap();
        assert_eq!(copy["count"], 1);
        assert_eq!(copy["events"][0]["label"], "Row 1");
        e.invoke("undo", json!({})).unwrap();
        let restored = e.invoke("query", json!({"selected_only":true})).unwrap();
        assert_eq!(restored["events"][0]["id"], "2");
    }
}

#[test]
fn export_selected_events_uses_the_full_selection_across_pages() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("many.csv");
    let mut csv = "entity,time,latitude,longitude\n".to_string();
    for i in 0..1002 {
        csv.push_str(&format!("A{i},2026-10-31T12:00:00Z,40,-73\n"));
    }
    std::fs::write(&file, csv).unwrap();
    let e = Engine::new(Project::empty(), dir.path().into()).unwrap();
    import(&e, &file, None);
    e.invoke("select_visible", json!({})).unwrap();
    let snap = e.invoke("snapshot", json!({"selection_limit":1})).unwrap();
    assert_eq!(snap["selected"].as_array().unwrap().len(), 1);
    assert_eq!(snap["selected_count"], 1002);
    let result = e
        .invoke(
            "export_selected",
            json!({"kind":"events","layer":snap["layers"][0]["source"]}),
        )
        .unwrap();
    assert_eq!(result["count"], 1002);
    assert_eq!(e.invoke("snapshot", json!({})).unwrap()["count"], 2004);
}
