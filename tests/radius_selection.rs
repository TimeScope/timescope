use chronoscope::{engine::Engine, model::Dataset, project::Project};
use serde_json::json;

#[test]
fn radius_selection_is_exact_across_pages_filters_and_dateline() {
    let dir = tempfile::tempdir().unwrap();
    let template = chronoscope::demo::dataset().events.remove(0);
    let mut events = vec![];
    for i in 0..1105 {
        let mut event = template.clone();
        event.id = i + 1;
        event.lat = Some(0.0);
        event.lon = Some(if i < 1100 { -179.999 } else { 170.0 });
        events.push(event);
    }
    let mut missing = template;
    missing.id = 1106;
    missing.lat = None;
    missing.lon = None;
    events.push(missing);
    let engine = Engine::new(
        Project::new(Dataset {
            events,
            ..Dataset::default()
        }),
        dir.path().into(),
    )
    .unwrap();
    engine
        .invoke("filter", json!({"filter":{"search":"no matching records"}}))
        .unwrap();
    let query =
        json!({"radius":{"latitude":0,"longitude":179.999,"meters":300},"apply_filter":false});
    assert_eq!(
        engine.invoke("select_query", query.clone()).unwrap()["selected"],
        1100
    );
    let mut filtered = query.clone();
    filtered["apply_filter"] = json!(true);
    assert_eq!(
        engine.invoke("select_query", filtered).unwrap()["selected"],
        0
    );
    for invalid in [0.0, -1.0] {
        let mut args = query.clone();
        args["radius"]["meters"] = json!(invalid);
        assert!(engine.invoke("select_query", args).is_err());
    }
    let mut all = query;
    all["radius"]["meters"] = json!(21000000);
    assert_eq!(
        engine.invoke("select_query", all).unwrap()["selected"],
        1105
    );
}

#[test]
fn indexed_radius_keeps_polar_points_and_polygon_centers_in_scope() {
    let dir = tempfile::tempdir().unwrap();
    let template = chronoscope::demo::dataset().events.remove(0);
    let mut events = Vec::new();
    for (i, (lat, lon)) in [
        (89.99, -179.0),
        (89.99, 90.0),
        (89.0, 179.0),
        (-89.99, 179.0),
    ]
    .into_iter()
    .enumerate()
    {
        let mut event = template.clone();
        event.id = i as u64 + 1;
        event.lat = Some(lat);
        event.lon = Some(lon);
        event.source = if i == 1 { "other" } else { "target" }.into();
        events.push(event);
    }
    let mut polygon = template;
    polygon.id = 5;
    polygon.lat = None;
    polygon.lon = None;
    polygon.source = "target".into();
    polygon.geometry_wkt = Some("POLYGON((-80 49,-77 49,-77 50,-80 49))".into());
    polygon.derive_shape_center().unwrap();
    let (lat, lon) = polygon.location().unwrap();
    events.push(polygon);
    let engine = Engine::new(
        Project::new(Dataset {
            events,
            ..Dataset::default()
        }),
        dir.path().into(),
    )
    .unwrap();
    let polar = json!({"radius":{"latitude":90,"longitude":179,"meters":1500},"source":"target","apply_filter":false});
    assert_eq!(engine.invoke("select_query", polar).unwrap()["selected"], 1);
    assert_eq!(
        engine.invoke("snapshot", json!({"compact":true})).unwrap()["selected"],
        json!(["1"])
    );
    let exact = json!({"radius":{"latitude":lat,"longitude":lon,"meters":1},"source":"target","apply_filter":false});
    assert_eq!(engine.invoke("select_query", exact).unwrap()["selected"], 1);
    assert_eq!(
        engine.invoke("snapshot", json!({"compact":true})).unwrap()["selected"],
        json!(["5"])
    );
}
