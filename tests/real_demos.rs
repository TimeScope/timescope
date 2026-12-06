use chronoscope::{engine::Engine, project::Project};
use serde_json::json;

#[test]
fn trajectory_demos_and_saved_views_start_with_readable_entities_and_tracks() {
    let data = tempfile::tempdir().unwrap();
    for id in [
        "flight-altitude",
        "starlink-orbits",
        "noaa-ais",
        "animal-gps",
        "local-wildlife",
        "stork-migration",
        "elephant-seals",
        "hurricanes",
    ] {
        let project = chronoscope::demos::load(id, data.path()).unwrap();
        project.validate().unwrap();
        for scene in
            std::iter::once(&project.scene).chain(project.views.iter().map(|view| &view.scene))
        {
            let display = scene.display.as_ref().unwrap();
            assert!(display.point_scale >= 1.2, "{id}: small entities");
            assert!(display.track_opacity >= 0.8, "{id}: faint tracks");
        }
        // Keep dense orbital paths as lines, rather than enabling 46,208 points.
        if id == "starlink-orbits" {
            assert!(!project.scene.display.as_ref().unwrap().show_points);
        }
    }
}

fn check_demos(cases: &[(&str, usize, usize, &str)]) {
    let data = tempfile::tempdir().unwrap();
    let engine = Engine::new(Project::empty(), data.path().into()).unwrap();
    let catalog = engine.invoke("demo_catalog", json!({})).unwrap();
    assert_eq!(catalog["demos"].as_array().unwrap().len(), 11);
    assert_eq!(engine.invoke("snapshot", json!({})).unwrap()["count"], 0);
    for &(id, count, entities, attribute) in cases {
        let opened = engine.invoke("demo_open", json!({"id":id})).unwrap();
        assert!(opened["scene"].is_object());
        let snapshot = engine.invoke("snapshot", json!({"compact":false})).unwrap();
        assert_eq!(snapshot["count"], count);
        assert_eq!(snapshot["entities"].as_object().unwrap().len(), entities);
        assert!(snapshot["views"].as_array().unwrap().len() >= 3);
        let rows = engine.invoke("query", json!({"limit":1})).unwrap();
        assert!(rows["events"][0]["attrs"][attribute].is_string(), "{rows}");
        let status = engine.invoke("workspace_status", json!({})).unwrap();
        assert!(
            status["source"].is_null(),
            "Never save over a bundled example"
        );
        assert_eq!(status["dirty"], true);
        let copy = data.path().join(format!("{id}.chronoscope"));
        engine.invoke("save", json!({"path":copy})).unwrap();
        engine.invoke("open", json!({"path":copy})).unwrap();
        assert_eq!(
            engine.invoke("snapshot", json!({})).unwrap()["count"],
            count
        );
    }
}

#[test]
fn representative_demo_is_an_editable_portable_copy() {
    check_demos(&[("local-wildlife", 3439, 3, "event-id")]);
}

#[test]
#[ignore = "full bundled-data matrix; run validate_local.py --tier full"]
fn bundled_demos_are_editable_copies_with_original_attributes_and_saved_views() {
    check_demos(&[
        ("noaa-ais", 8473, 10, "mmsi"),
        ("animal-gps", 15697, 3, "event-id"),
        ("hurricanes", 3568, 83, "storm_id"),
        ("local-wildlife", 3439, 3, "event-id"),
        ("stork-migration", 6090, 3, "individual-local-identifier"),
        ("elephant-seals", 15501, 3, "MAXDEPTH"),
    ]);
}

#[test]
fn invalid_demo_id_preserves_current_workspace_and_scoped_mcp_can_open_known_demos() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let engine = Engine::new(Project::empty(), data.path().into()).unwrap();
    assert!(engine
        .invoke("demo_open", json!({"id":"../../private"}))
        .is_err());
    assert_eq!(engine.invoke("snapshot", json!({})).unwrap()["count"], 0);
    let result = chronoscope::mcp::handle(&engine, root.path(), json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"timescope_demo_open","arguments":{"id":"noaa-ais"}}})).unwrap();
    assert_eq!(result["result"]["isError"], false, "{result}");
    assert_eq!(engine.invoke("snapshot", json!({})).unwrap()["count"], 8473);
    let before = engine.invoke("snapshot", json!({})).unwrap();
    assert!(engine.invoke("demo_open", json!({"id":"missing"})).is_err());
    assert!(engine
        .invoke("demo_open", json!({"id":"madagascar-uav"}))
        .is_err());
    assert_eq!(engine.invoke("snapshot", json!({})).unwrap(), before);
}

#[test]
fn seal_dive_values_intervals_and_saved_chart_keep_the_published_meaning() {
    let data = tempfile::tempdir().unwrap();
    let project = chronoscope::demos::load("elephant-seals", data.path()).unwrap();
    let mut deepest = 0.0_f64;
    for event in &project.dataset.events {
        let depth: f64 = event.attrs["MAXDEPTH"].parse().unwrap();
        let duration: f64 = event.attrs["DURATION"].parse().unwrap();
        assert_eq!(event.value, Some(depth));
        assert_eq!(event.attrs["value_unit"], "m");
        assert!(event.attrs["position_method"].contains("modelled"));
        // Both endpoints use the app's minute clock, with original seconds kept.
        assert!(((event.end.unwrap() - event.time) - duration).abs() < 60.0);
        deepest = deepest.max(depth);
    }
    assert_eq!(
        project.scene.chart_presets[0].name,
        "Daily deepest dive (m)"
    );
    let config = project.scene.chart.clone().unwrap();
    let engine = Engine::new(project, data.path().into()).unwrap();
    let chart = engine
        .invoke("chart_data", json!({"config":config}))
        .unwrap();
    assert_eq!(chart["input_count"], 15501);
    assert_eq!(chart["evaluated_count"], 15501);
    assert_eq!(chart["excluded_count"], 0);
    let chart_max = chart["rows"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|row| row["y"].as_f64())
        .fold(0.0_f64, f64::max);
    assert_eq!(chart_max, deepest);
}

#[test]
fn columbia_gorge_keeps_a_full_week_and_both_offline_assets() {
    let profile = tempfile::tempdir().unwrap();
    let project = chronoscope::demos::load("columbia-gorge", profile.path()).unwrap();
    let (first, last) = project.dataset.time_bounds();
    assert!(last - first >= 7. * 86_400.);
    assert_eq!(project.dataset.events.len(), 4548);
    let vessels = project
        .dataset
        .events
        .iter()
        .map(|event| &event.attrs["mmsi"])
        .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(vessels.len(), 25);
    let opening = &project.views[0].scene;
    assert_eq!(project.scene.mode, "globe");
    assert_eq!(opening.mode, "globe");
    assert!(opening.globe_time && !opening.globe_altitude);
    assert!(opening.cesium_camera.is_some());
    let [west, south, east, north] = opening.bounds.unwrap();
    let width = (east - west) * 111319.4908 * ((south + north) / 2.).to_radians().cos();
    let height = (north - south) * 111319.4908;
    let display_height = (width.max(height) * 0.12) * opening.globe_time_scale.unwrap();
    assert!((display_height - 600.).abs() < 0.01);
    assert_eq!(project.views[1].scene.mode, "space-time");
    assert_eq!(project.views[2].scene.mode, "map");
    let settings = project.workspace.unwrap();
    assert!(!settings.preferences.terrain_builtin);
    assert_eq!(settings.preferences.map_layers.unwrap().len(), 0);
    let tile = chronoscope::terrain::inspect(&settings.terrain_files[0]).unwrap();
    assert!(tile.width > 800 && tile.height > 500);
    assert_eq!(project.gis_layers.len(), 1);
    let photo = &project.gis_layers[0];
    let mut package = zip::ZipArchive::new(std::fs::File::open(&photo.asset).unwrap()).unwrap();
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(
        &mut package.by_name("bonneville-naip.jpg").unwrap(),
        &mut bytes,
    )
    .unwrap();
    let raster =
        image::ImageReader::with_format(std::io::Cursor::new(bytes), image::ImageFormat::Jpeg);
    assert_eq!(raster.into_dimensions().unwrap(), (3900, 2500));
    assert_eq!(project.provenance.len(), 3);

    let engine = Engine::new(Project::empty(), profile.path().into()).unwrap();
    let opened = engine
        .invoke("demo_open", json!({"id":"columbia-gorge"}))
        .unwrap();
    assert_eq!(opened["missing_resources"], json!([]));
    let prefs = engine.invoke("preferences", json!({})).unwrap();
    assert_eq!(prefs["terrain_builtin"], false);
    assert_eq!(prefs["basemap"], "none");
    let active_terrain = engine.invoke("terrain_info", json!({})).unwrap();
    assert_eq!(active_terrain["tiles"][0]["width"], tile.width);
}
