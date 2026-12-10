use chronoscope::{engine::Engine, project::Project};
use serde_json::{json, Value};
use std::{
    io::Write,
    path::{Path, PathBuf},
};
fn sample(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/gis")
        .join(name)
}
fn invoke(engine: &Engine, name: &str, args: Value) -> Value {
    let result = engine
        .invoke(name, args)
        .unwrap_or_else(|e| panic!("{name}: {e}"));
    chronoscope::schema::validate_output(name, &result)
        .unwrap_or_else(|e| panic!("{name} output: {e}: {result}"));
    result
}
fn engine(dir: &Path) -> Engine {
    Engine::new(Project::new(Default::default()), dir.to_owned()).unwrap()
}
#[test]
fn every_tabular_gis_format_has_reference_attributes_and_ticketed_events() {
    let dir = tempfile::tempdir().unwrap();
    let e = engine(dir.path());
    for (file, format, count) in [
        ("events.geojson", "geojson", 3),
        ("boundaries.topojson", "topojson", 2),
        ("timed-zones.kml", "kml", 1),
        ("moving.czml", "czml", 3),
        ("track.gpx", "gpx", 4),
    ] {
        let probe = invoke(&e, "file_probe", json!({"path":sample(file)}));
        assert_eq!(probe["kind"], "gis");
        assert_eq!(probe["format"], format);
        let loaded = invoke(&e, "gis_load", json!({"path":sample(file)}));
        let id = &loaded["layer"]["id"];
        assert_eq!(loaded["layer"]["feature_count"], count);
        assert_eq!(
            loaded["layer"]["resource_count"],
            if ["geojson", "topojson"].contains(&format) {
                2
            } else {
                1
            },
            "only dependencies and normalized IDs are bundled"
        );
        let table = invoke(&e, "gis_table", json!({"id":id,"limit":10}));
        assert_eq!(table["count"], count);
        let preview = invoke(&e, "gis_import_preview", json!({"id":id}));
        assert_eq!(preview["sheets"][0]["count"], count);
        if format != "topojson" {
            let committed = invoke(
                &e,
                "import_commit",
                json!({"import_id":preview["import_id"],"mapping":preview["sheets"][0]["mapping"],"append":false}),
            );
            assert_eq!(committed["accepted"], count, "{file}");
            assert!(
                committed.get("needs_review").is_none(),
                "{file}: {committed}"
            );
            let events = invoke(&e, "events", json!({"limit":10}));
            for event in events["events"].as_array().unwrap() {
                assert!(
                    chronoscope::timestamps::utc_time(event["time"].as_f64().unwrap()).is_some()
                );
            }
        }
    }
    assert_eq!(
        invoke(&e, "gis_layers", json!({}))["layers"]
            .as_array()
            .unwrap()
            .len(),
        5,
        "replacing Events retains reference layers"
    );
}
#[test]
fn json_sniffing_keeps_workspaces_and_gis_separate() {
    let dir = tempfile::tempdir().unwrap();
    let e = engine(dir.path());
    let workspace = dir.path().join("legacy.chrono.JSON");
    invoke(&e, "save", json!({"path":workspace}));
    assert_eq!(
        invoke(&e, "file_probe", json!({"path":workspace}))["kind"],
        "workspace"
    );
    let source = dir.path().join("zones.json");
    std::fs::copy(sample("events.geojson"), &source).unwrap();
    assert_eq!(
        invoke(&e, "file_probe", json!({"path":source}))["format"],
        "geojson"
    );
}
#[test]
fn kmz_companions_portable_save_autosave_and_reopen_without_originals() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("source");
    std::fs::create_dir(&input).unwrap();
    let kmz = input.join("zones.kmz");
    let mut zip = zip::ZipWriter::new(std::fs::File::create(&kmz).unwrap());
    let opts = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    zip.start_file("doc.kml", opts).unwrap();
    zip.write_all(&std::fs::read(sample("timed-zones.kml")).unwrap())
        .unwrap();
    zip.start_file("icons/note.txt", opts).unwrap();
    zip.write_all(b"retained KMZ companion").unwrap();
    zip.finish().unwrap();
    let profile = dir.path().join("profile");
    let e = engine(&profile);
    let loaded = invoke(&e, "gis_load", json!({"path":kmz}));
    let id = &loaded["layer"]["id"];
    invoke(
        &e,
        "gis_set",
        json!({"id":id,"selected":["warning"],"name":"Shared zones"}),
    );
    let file = dir.path().join("shared.chronoscope");
    assert_eq!(
        invoke(&e, "save", json!({"path":file}))["format"],
        "sqlite_v3"
    );
    std::fs::remove_dir_all(&input).unwrap();
    std::fs::remove_dir_all(profile.join("gis-assets")).unwrap();
    let other = engine(&dir.path().join("recipient"));
    invoke(&other, "open", json!({"path":file}));
    let layers = invoke(&other, "gis_layers", json!({}));
    assert_eq!(layers["layers"][0]["selected"], json!(["warning"]));
    assert_eq!(layers["layers"][0]["name"], "Shared zones");
    let content = invoke(
        &other,
        "gis_read",
        json!({"id":id,"resource":"icons/note.txt","offset":0,"limit":7}),
    );
    assert_eq!(content["total"], 22);
    let preview = invoke(&other, "gis_import_preview", json!({"id":id}));
    assert_eq!(preview["sheets"][0]["count"], 1);
    // Automatic copies intentionally refer to managed assets, rather than copying
    // large resource blobs every 30 seconds; they must still reopen normally.
    invoke(&other, "gis_set", json!({"id":id,"enabled":false}));
    let saved = invoke(&other, "autosave_unsaved", json!({}));
    let auto = saved["autosave_path"].as_str().unwrap();
    let third = engine(&dir.path().join("third"));
    invoke(&third, "open", json!({"path":auto}));
    assert_eq!(
        invoke(&third, "gis_layers", json!({}))["layers"][0]["enabled"],
        false
    );
}
#[test]
fn malformed_crs_archives_and_escape_paths_leave_workspace_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    let e = engine(dir.path());
    let wrong = dir.path().join("projected.geojson");
    std::fs::write(&wrong,r#"{"type":"FeatureCollection","crs":{"type":"name","properties":{"name":"EPSG:3857"}},"features":[]}"#).unwrap();
    assert!(e
        .invoke("gis_load", json!({"path":wrong}))
        .unwrap_err()
        .contains("reproject"));
    let kmz = dir.path().join("evil.kmz");
    let mut zip = zip::ZipWriter::new(std::fs::File::create(&kmz).unwrap());
    zip.start_file("../escape.kml", zip::write::SimpleFileOptions::default())
        .unwrap();
    zip.write_all(b"<kml/>").unwrap();
    zip.finish().unwrap();
    assert!(e.invoke("gis_load", json!({"path":kmz})).is_err());
    let kml = dir.path().join("bad.kml");
    std::fs::write(&kml,r#"<kml xmlns="http://www.opengis.net/kml/2.2"><Document><Style><IconStyle><Icon><href>../secret.png</href></Icon></IconStyle></Style></Document></kml>"#).unwrap();
    assert!(e.invoke("gis_load", json!({"path":kml})).is_err());
    assert_eq!(invoke(&e, "gis_layers", json!({}))["layers"], json!([]));
    let loaded = invoke(&e, "gis_load", json!({"path":sample("events.geojson")}));
    assert!(e
        .invoke(
            "gis_read",
            json!({"id":loaded["layer"]["id"],"resource":"../secret"})
        )
        .is_err());
}
#[test]
fn shape_center_events_keep_shapes_render_markers_and_cluster_exactly() {
    let dir = tempfile::tempdir().unwrap();
    let e = engine(dir.path());
    let preview = invoke(
        &e,
        "import_preview",
        json!({"path":sample("events.geojson")}),
    );
    invoke(
        &e,
        "import_commit",
        json!({"import_id":preview["import_id"],"mapping":preview["sheets"][0]["mapping"]}),
    );
    let events = invoke(&e, "events", json!({"limit":10}));
    let polygon = events["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["entity"] == "Storm zone")
        .unwrap();
    assert_eq!(polygon["location_kind"], "shape-center");
    assert!(polygon["geometry_wkt"]
        .as_str()
        .unwrap()
        .starts_with("POLYGON"));
    assert!(polygon["lat"].is_number());
    let packed = invoke(&e, "render_data", json!({}));
    assert_eq!(packed["located_count"], 3);
    assert_eq!(packed["shape_center_ids"].as_array().unwrap().len(), 2);
    let shapes = invoke(&e, "render_geometries", json!({}));
    assert_eq!(
        shapes["count"], 2,
        "center markers do not replace polygon geometry"
    );
    let grid = invoke(
        &e,
        "display_data",
        json!({"level":2,"time_bin_minutes":0,"partition":"all","weight":"count","max_cells":100}),
    );
    assert_eq!(
        grid["bins"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| b["count"].as_u64().unwrap())
            .sum::<u64>(),
        3
    );
}

#[test]
fn shape_centers_read_legacy_workspace_data_and_display_options() {
    let dir = tempfile::tempdir().unwrap();
    let e = engine(dir.path());
    let preview = invoke(
        &e,
        "import_preview",
        json!({"path":sample("events.geojson")}),
    );
    invoke(
        &e,
        "import_commit",
        json!({"import_id":preview["import_id"],"mapping":preview["sheets"][0]["mapping"]}),
    );
    invoke(&e, "gis_load", json!({"path":sample("timed-zones.kml")}));
    for (old_setting, old_kind) in [
        ("show_centroids", "polygon-centroid"),
        ("show_shape_centroids", "shape-centroid"),
    ] {
        let display = invoke(
            &e,
            "view_set",
            json!({"display":{"show_shape_centers":true,"show_tracks":false}}),
        );
        assert_eq!(display["scene"]["display"]["show_shape_centers"], true);
        let display = invoke(&e, "view_set", json!({"display":{(old_setting):false}}));
        assert_eq!(display["scene"]["display"]["show_shape_centers"], false);
        assert_eq!(display["scene"]["display"]["show_tracks"], false);
        assert!(display["scene"]["display"].get(old_setting).is_none());

        let path = dir.path().join(format!("{old_kind}.timescope"));
        assert_eq!(
            invoke(&e, "save", json!({"path":path}))["format"],
            "sqlite_v3"
        );
        {
            let connection = rusqlite::Connection::open(&path).unwrap();
            assert_eq!(
                connection
                    .execute(
                        "UPDATE events SET payload=json_set(payload,'$.location_kind',?1) WHERE json_extract(payload,'$.location_kind')='shape-center'",
                        [old_kind],
                    )
                    .unwrap(),
                2
            );
            connection
                .execute(
                    "UPDATE meta SET value=replace(value,'\"show_shape_centers\"',?1) WHERE key='project'",
                    [json!(old_setting).to_string()],
                )
                .unwrap();
        }
        let reopened = engine(&dir.path().join(old_kind));
        let open = invoke(&reopened, "open", json!({"path":path}));
        assert_eq!(open["scene"]["display"]["show_shape_centers"], false);
        let packed = invoke(&reopened, "render_data", json!({}));
        assert_eq!(packed["shape_center_ids"].as_array().unwrap().len(), 2);
        let shapes = invoke(&reopened, "render_geometries", json!({}));
        assert_eq!(shapes["count"], 2);
        let context = invoke(&reopened, "analysis_context", json!({}));
        assert_eq!(context["derived_shape_centers"], 2);
        for args in [json!({}), json!({"fields":["location_kind"]})] {
            let events = invoke(&reopened, "events", args);
            assert_eq!(
                events["events"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|event| event["location_kind"] == "shape-center")
                    .count(),
                2
            );
        }
    }
}

#[test]
fn native_json_ids_remain_exact_above_javascript_integer_precision_and_z_is_retained() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("ids.geojson");
    std::fs::write(&path,r#"{"type":"FeatureCollection","features":[{"type":"Feature","id":9007199254740993,"properties":{"timestamp":"2025-09-01T12:10Z"},"geometry":{"type":"Point","coordinates":[12,48,123.5]}}]}"#).unwrap();
    let e = engine(dir.path());
    let layer = invoke(&e, "gis_load", json!({"path":path}))["layer"].clone();
    let table = invoke(
        &e,
        "gis_table",
        json!({"id":layer["id"],"feature_id":"9007199254740993"}),
    );
    assert_eq!(table["count"], 1);
    assert_eq!(table["rows"][0]["geometry_wkt"], "POINT Z(12 48 123.5)");
    let resource = invoke(
        &e,
        "gis_read",
        json!({"id":layer["id"],"resource":layer["entrypoint"]}),
    );
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(resource["data"].as_str().unwrap())
        .unwrap();
    let document: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(document["features"][0]["id"], "9007199254740993");
}
#[test]
fn native_models_tiles_and_gpx_samples_keep_explicit_identity_and_dependencies() {
    let dir = tempfile::tempdir().unwrap();
    let e = engine(dir.path());
    assert!(
        e.invoke("gis_load", json!({"path":sample("box/Box.gltf")}))
            .is_err(),
        "model location must not be invented"
    );
    for (file, resources, position) in [
        ("box/Box.gltf", 2, Some([12., 48., 100.])),
        ("box/Box.glb", 1, Some([12., 48., 100.])),
        ("box/tileset.json", 2, None),
    ] {
        let mut args = json!({"path":sample(file)});
        if let Some(position) = position {
            args["position"] = json!(position);
        }
        let layer = invoke(&e, "gis_load", args)["layer"].clone();
        assert_eq!(layer["resource_count"], resources);
        assert_eq!(layer["position"], json!(position));
    }
    let layer = invoke(&e, "gis_load", json!({"path":sample("track.gpx")}))["layer"].clone();
    let rows = invoke(
        &e,
        "gis_table",
        json!({"id":layer["id"],"feature_id":"_chronoscope_trk_1"}),
    );
    assert_eq!(rows["count"], 3);
}

#[test]
fn timeline_bin_selection_uses_enabled_reference_layer_time_bounds() {
    let d = tempfile::tempdir().unwrap();
    let mut data = chronoscope::demo::dataset();
    data.events.truncate(2);
    for (i, event) in data.events.iter_mut().enumerate() {
        event.time = 1_750_000_000. + i as f64 * 86_400.;
        event.end = None;
    }
    let e = Engine::new(Project::new(data), d.path().to_owned()).unwrap();
    let layer = invoke(&e, "gis_load", json!({"path":sample("timed-zones.kml")}));
    for enabled in [true, false] {
        invoke(
            &e,
            "gis_set",
            json!({"id":layer["layer"]["id"],"enabled":enabled}),
        );
        let frame = invoke(&e, "snapshot", json!({}));
        let bins = frame["histogram"].as_array().unwrap();
        assert_eq!(bins[99], if enabled { 0 } else { 1 });
        for (bin, count) in bins.iter().enumerate().filter(|(_, value)| **value != 0) {
            assert_eq!(
                invoke(&e, "select_visible", json!({"bin":bin}))["selected"],
                *count
            );
        }
        assert_eq!(
            invoke(&e, "select_visible", json!({"bin":99}))["selected"],
            bins[99]
        );
    }
}

#[test]
fn gltf_tileset_is_detected_packaged_with_companions_and_reopened_without_placement() {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("tiles.gltf");
    std::fs::write(temp.path().join("mesh.bin"), b"fixture").unwrap();
    std::fs::write(
        &source,
        serde_json::to_vec(&json!({
            "asset":{"version":"2.1"},
            "extensionsUsed":["3DTILES_tileset"],
            "extensions":{"3DTILES_tileset":{"geometricError":100}},
            "scenes":[{"nodes":[0]}],
            "nodes":[{"extensions":{"3DTILES_tileset":{"geometricError":0,"refine":"ADD"}},
                "boundingVolume":{"shape":0}}],
            "shapes":[{"type":"box","box":{"size":[1,1,1]}}],
            "buffers":[{"uri":"mesh.bin","byteLength":7}]
        }))
        .unwrap(),
    )
    .unwrap();
    let e = engine(temp.path());
    assert_eq!(
        invoke(&e, "file_probe", json!({"path":source}))["format"],
        "tiles3d"
    );
    let layer = invoke(&e, "gis_load", json!({"path":source}))["layer"].clone();
    assert_eq!(layer["resource_count"], 2);
    assert_eq!(layer["entrypoint"], "tiles.gltf");
    assert!(layer["position"].is_null());
    let saved = temp.path().join("tiles.timescope");
    invoke(&e, "save", json!({"path":saved}));
    std::fs::remove_file(source).unwrap();
    let other = tempfile::tempdir().unwrap();
    let reopened = engine(other.path());
    invoke(&reopened, "open", json!({"path":saved}));
    assert_eq!(
        invoke(
            &reopened,
            "gis_read",
            json!({"id":layer["id"],"resource":"mesh.bin"})
        )["total"],
        7
    );
}

#[test]
fn geotiff_is_portable_and_preserves_original_bytes_and_nodata() {
    use base64::Engine as _;
    use tiff::{
        encoder::{colortype::Gray8, TiffEncoder},
        tags::Tag,
    };
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("survey.tif");
    let mut tiff = TiffEncoder::new(std::fs::File::create(&path).unwrap()).unwrap();
    let mut image = tiff.new_image::<Gray8>(2, 2).unwrap();
    image
        .encoder()
        .write_tag(
            Tag::GeoKeyDirectoryTag,
            &[
                1u16, 1, 0, 3, 1024, 0, 1, 2, 1025, 0, 1, 1, 2048, 0, 1, 4326,
            ][..],
        )
        .unwrap();
    image
        .encoder()
        .write_tag(Tag::ModelPixelScaleTag, &[0.5f64, 0.5, 0.][..])
        .unwrap();
    image
        .encoder()
        .write_tag(Tag::ModelTiepointTag, &[0f64, 0., 0., -80., 44., 0.][..])
        .unwrap();
    image.encoder().write_tag(Tag::GdalNodata, "0").unwrap();
    image.write_data(&[0, 25, 99, 255]).unwrap();
    drop(tiff);
    let original = std::fs::read(&path).unwrap();
    let e = engine(temp.path());
    assert_eq!(
        invoke(&e, "file_probe", json!({"path":path}))["format"],
        "geotiff"
    );
    let layer = invoke(&e, "gis_load", json!({"path":path}))["layer"].clone();
    assert_eq!(layer["bounds"], json!([-80., 43., -79., 44.]));
    assert_eq!(layer["feature_count"], 0);
    let id = &layer["id"];
    let save = temp.path().join("raster.timescope");
    invoke(&e, "save", json!({"path":save}));
    std::fs::remove_file(path).unwrap();

    let other = tempfile::tempdir().unwrap();
    let reopened = engine(other.path());
    invoke(&reopened, "open", json!({"path":save}));
    let read = |resource| {
        let result = invoke(&reopened, "gis_read", json!({"id":id,"resource":resource}));
        base64::engine::general_purpose::STANDARD
            .decode(result["data"].as_str().unwrap())
            .unwrap()
    };
    assert_eq!(read("survey.tif"), original);
    let overlay = image::load_from_memory(&read(layer["entrypoint"].as_str().unwrap()))
        .unwrap()
        .to_rgba8();
    assert_eq!(overlay.get_pixel(0, 0).0, [0, 0, 0, 0]);
    assert_eq!(overlay.get_pixel(1, 0).0, [25, 25, 25, 255]);
    assert!(reopened
        .invoke("gis_import_preview", json!({"id":id}))
        .is_err());
}

fn local_service(
    requests: usize,
    response: impl Fn(&str) -> (String, Vec<u8>) + Send + 'static,
) -> (String, std::thread::JoinHandle<()>) {
    use std::{
        io::{BufRead, BufReader},
        net::TcpListener,
        time::{Duration, Instant},
    };
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let addr = format!("http://{}", listener.local_addr().unwrap());
    let thread = std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(20);
        for _ in 0..requests {
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(e)
                        if e.kind() == std::io::ErrorKind::WouldBlock
                            && Instant::now() < deadline =>
                    {
                        std::thread::sleep(Duration::from_millis(5))
                    }
                    Err(e) => panic!("Missing expected GIS service request: {e}"),
                }
            };
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut reader = BufReader::new(&stream);
            let mut headers = String::new();
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                    break;
                }
                headers.push_str(&line);
            }
            let (response_headers, bytes) = response(&headers);
            write!(
                stream,
                "HTTP/1.1 {response_headers}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                bytes.len()
            )
            .unwrap();
            stream.write_all(&bytes).unwrap();
        }
    });
    (addr, thread)
}

#[test]
fn ogc_features_pages_and_refreshes_a_portable_snapshot_by_exact_id() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let count = AtomicUsize::new(0);
    let (url, server) = local_service(4, move |headers| {
        let request = headers.lines().next().unwrap();
        let page = count.fetch_add(1, Ordering::Relaxed);
        let first_page = page.is_multiple_of(2);
        assert!(request.starts_with("GET /collections/trees/items?"));
        if first_page {
            assert!(request.contains("bbox=170%2C-8%2C-170%2C9"));
            assert!(request.contains("datetime=2026-12-05"));
        }
        let features = json!({
            "type":"FeatureCollection",
            "features":[{"type":"Feature","id":if first_page { 9_007_199_254_740_993u64 } else { 2 },
                "properties":{"visit":page},"geometry":{"type":"Point","coordinates":[179,4]}}],
            "links":if first_page {json!([{"rel":"next","href":"?page=2"}])} else { json!([]) },
        });
        (
            "200 OK\r\nContent-Type: application/geo+json".into(),
            serde_json::to_vec(&features).unwrap(),
        )
    });
    let temp = tempfile::tempdir().unwrap();
    let e = engine(temp.path());
    let layer = invoke(
        &e,
        "gis_connect",
        json!({
            "url":format!("{url}/collections/trees/items"), "name":"Trees",
            "bounds":[170., -8., -170., 9.], "datetime":"2026-12-05"
        }),
    )["layer"]
        .clone();
    let id = &layer["id"];
    let table = invoke(
        &e,
        "gis_table",
        json!({"id":id,"feature_id":"9007199254740993"}),
    );
    assert_eq!(table["rows"][0]["properties"]["visit"], "0");
    invoke(
        &e,
        "gis_set",
        json!({"id":id,"selected":["9007199254740993"]}),
    );
    let updated = invoke(&e, "gis_refresh", json!({"id":id}));
    assert_eq!(updated["layer"]["id"], *id);
    assert_eq!(updated["layer"]["selected"], json!(["9007199254740993"]));
    assert_eq!(updated["layer"]["feature_count"], 2);
    assert_ne!(layer["sha256"], updated["layer"]["sha256"]);
    let save = temp.path().join("live.timescope");
    invoke(&e, "save", json!({"path":save}));
    server.join().unwrap();
    let other = tempfile::tempdir().unwrap();
    let reopened = engine(other.path());
    invoke(&reopened, "open", json!({"path":save}));
    let table = invoke(
        &reopened,
        "gis_table",
        json!({"id":id,"feature_id":"9007199254740993"}),
    );
    assert_eq!(table["rows"][0]["properties"]["visit"], "2");
}

#[test]
fn wms_axis_order_and_wrapped_rasters_follow_the_configured_date() {
    use chronoscope::wmts::{MapConfig, MapProtocol};
    let png = image::DynamicImage::new_rgb8(2, 2);
    let mut bytes = std::io::Cursor::new(Vec::new());
    png.write_to(&mut bytes, image::ImageFormat::Png).unwrap();
    let (url, server) = local_service(3, move |headers| {
        let path = headers
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap();
        let uri = reqwest::Url::parse(&format!("http://localhost{path}")).unwrap();
        let query: std::collections::BTreeMap<_, _> = uri.query_pairs().collect();
        assert_eq!(query["TIME"], "2026-12-05");
        assert_eq!(query["LAYERS"], "ice");
        assert_eq!(query["token"], "fixture");
        if query["VERSION"] == "1.3.0" {
            assert_eq!(query["CRS"], "EPSG:4326");
            assert!(["80,-180,90,-170", "80,170,90,180"].contains(&query["BBOX"].as_ref()));
        } else {
            assert_eq!(query["SRS"], "EPSG:4326");
            assert_eq!(query["BBOX"], "170,80,175,90");
        }
        (
            "200 OK\r\nContent-Type: image/png".into(),
            bytes.get_ref().clone(),
        )
    });
    let temp = tempfile::tempdir().unwrap();
    let e = engine(temp.path());
    let mut config = MapConfig {
        protocol: MapProtocol::Wms130,
        url: format!("{url}/wms?token=fixture&REQUEST=GetCapabilities"),
        matrix_set: "EPSG:4326".into(),
        layer: "ice".into(),
        time: "2026-12-05".into(),
        enabled: true,
        ..Default::default()
    };
    let wrapped = invoke(
        &e,
        "map_rasters",
        json!({"config":config,"bounds":[170.,80.,-170.,90.]}),
    );
    assert_eq!(wrapped["total_tiles"], 2);
    assert_eq!(wrapped["tiles"][0]["request"]["geographic"], true);
    config.protocol = MapProtocol::Wms111;
    let legacy = invoke(
        &e,
        "map_rasters",
        json!({"config":config,"bounds":[170.,80.,175.,90.]}),
    );
    assert_eq!(legacy["total_tiles"], 1);
    server.join().unwrap();
}

// Classic little-endian TIFF with four uncompressed 512x512 tiles and WGS84 tags.
fn tiled_geotiff() -> Vec<u8> {
    let u16s = |values: &[u16]| {
        values
            .iter()
            .flat_map(|n| n.to_le_bytes())
            .collect::<Vec<_>>()
    };
    let u32s = |values: &[u32]| {
        values
            .iter()
            .flat_map(|n| n.to_le_bytes())
            .collect::<Vec<_>>()
    };
    let f64s = |values: &[f64]| {
        values
            .iter()
            .flat_map(|n| n.to_le_bytes())
            .collect::<Vec<_>>()
    };
    let tile = 512 * 512;
    let tiles_at = 4096;
    let tags = [
        (256, 4, 1, u32s(&[1024])),
        (257, 4, 1, u32s(&[1024])),
        (258, 3, 1, u16s(&[8])),
        (259, 3, 1, u16s(&[1])),
        (262, 3, 1, u16s(&[1])),
        (277, 3, 1, u16s(&[1])),
        (322, 4, 1, u32s(&[512])),
        (323, 4, 1, u32s(&[512])),
        (
            324,
            4,
            4,
            u32s(&[
                tiles_at,
                tiles_at + tile,
                tiles_at + 2 * tile,
                tiles_at + 3 * tile,
            ]),
        ),
        (325, 4, 4, u32s(&[tile; 4])),
        (33550, 12, 3, f64s(&[1. / 1024., 1. / 1024., 0.])),
        (33922, 12, 6, f64s(&[0., 0., 0., -80., 44., 0.])),
        (
            34735,
            3,
            12,
            u16s(&[1, 1, 0, 2, 1024, 0, 1, 2, 2048, 0, 1, 4326]),
        ),
    ];
    let mut bytes = b"II*\x00\x08\x00\x00\x00".to_vec();
    bytes.extend((tags.len() as u16).to_le_bytes());
    let mut extra = Vec::new();
    let ifd_end = 10 + tags.len() * 12 + 4;
    for (id, kind, count, value) in tags {
        bytes.extend(u16s(&[id, kind]));
        bytes.extend(u32s(&[count]));
        if value.len() <= 4 {
            bytes.extend(&value);
            bytes.resize(bytes.len() + 4 - value.len(), 0);
        } else {
            bytes.extend(u32s(&[(ifd_end + extra.len()) as u32]));
            extra.extend(value);
        }
    }
    bytes.extend([0; 4]);
    bytes.extend(extra);
    bytes.resize(tiles_at as usize, 0);
    for n in [25, 75, 150, 225] {
        bytes.resize(bytes.len() + tile as usize, n);
    }
    bytes
}

#[test]
fn cog_viewport_reads_only_required_byte_ranges_and_refuses_full_responses() {
    use base64::Engine as _;
    use chronoscope::wmts::{MapConfig, MapProtocol};
    let fixture = tiled_geotiff();
    let (url, server) = local_service(2, move |headers| {
        let range = headers
            .lines()
            .find_map(|line| {
                line.to_ascii_lowercase()
                    .strip_prefix("range: bytes=")
                    .map(str::to_owned)
            })
            .unwrap();
        let (start, end) = range.split_once('-').unwrap();
        let start: usize = start.parse().unwrap();
        let end = end.parse::<usize>().unwrap().min(fixture.len() - 1);
        assert!(
            [0, 524288].contains(&start),
            "unexpected data range {start}..{end}"
        );
        if start != 0 {
            assert!(headers
                .to_ascii_lowercase()
                .contains("if-match: \"fixture\""));
        }
        (
            format!(
                "206 Partial Content\r\nETag: \"fixture\"\r\nContent-Range: bytes {start}-{end}/{}",
                fixture.len()
            ),
            fixture[start..=end].to_vec(),
        )
    });
    let temp = tempfile::tempdir().unwrap();
    let e = engine(temp.path());
    let mut config = MapConfig {
        protocol: MapProtocol::Cog,
        url: format!("{url}/image.tif"),
        ..Default::default()
    };
    let bounds = json!([-79.88, 43.15, -79.81, 43.22]);
    let image = invoke(
        &e,
        "map_rasters",
        json!({"config":config,"bounds":bounds,"target_pixels":16}),
    );
    let uri = image["tiles"][0]["data_url"].as_str().unwrap();
    let data = base64::engine::general_purpose::STANDARD
        .decode(uri.split_once(',').unwrap().1)
        .unwrap();
    let pixels = image::load_from_memory(&data).unwrap().to_rgba8();
    assert!(pixels.pixels().all(|p| p.0 == [150, 150, 150, 255]));
    assert_eq!(image["requests"], 2);
    server.join().unwrap();
    let (url, server) = local_service(1, |_| ("200 OK".into(), vec![]));
    config.url = format!("{url}/image.tif");
    let error = e
        .invoke("map_rasters", json!({"config":config,"bounds":bounds}))
        .unwrap_err();
    assert!(error.contains("HTTP byte ranges"), "{error}");
    server.join().unwrap();
}

#[test]
fn selected_gis_exports_are_independent_portable_feature_layers() {
    let dir = tempfile::tempdir().unwrap();
    let e = engine(&dir.path().join("profile"));
    let mut copies = Vec::new();
    for file in [
        "events.geojson",
        "boundaries.topojson",
        "timed-zones.kml",
        "moving.czml",
        "track.gpx",
        "vector/events.shp",
        "vector/features.gpkg",
    ] {
        let loaded = invoke(&e, "gis_load", json!({"path":sample(file)}));
        let id = &loaded["layer"]["id"];
        let table = invoke(&e, "gis_table", json!({"id":id}));
        let mut expected = table["rows"][0].clone();
        if file == "track.gpx" {
            expected["geometry_wkt"] = json!("POINT Z(-79 25 10)");
        }
        let args = json!({"kind":"gis","layer":id});
        assert!(e.invoke("export_selected", args.clone()).is_err());
        invoke(&e, "gis_set", json!({"id":id,"selected":[expected["id"]]}));
        let exported = invoke(&e, "export_selected", args);
        assert_eq!(exported["count"], 1);
        let layers = invoke(&e, "gis_layers", json!({}));
        let copy = layers["layers"].as_array().unwrap().last().unwrap().clone();
        assert_eq!(copy["name"], exported["name"]);
        assert_eq!(copy["format"], "geojson");
        assert_eq!(copy["selected"], json!([]));
        assert_ne!(&copy["id"], id);
        let rows = invoke(&e, "gis_table", json!({"id":copy["id"]}));
        assert_eq!(rows["rows"], json!([expected]), "{file}");
        assert_eq!(
            invoke(&e, "gis_table", json!({"id":id}))["count"],
            table["count"]
        );
        invoke(&e, "undo", json!({}));
        assert!(e.invoke("gis_table", json!({"id":copy["id"]})).is_err());
        invoke(&e, "redo", json!({}));
        // Removing the original reference layer has no effect on its exported copy.
        invoke(&e, "gis_remove", json!({"id":id}));
        copies.push((copy["id"].clone(), expected));
    }
    let workspace = dir.path().join("exported.timescope");
    invoke(&e, "save", json!({"path":workspace}));
    drop(e);
    std::fs::remove_dir_all(dir.path().join("profile")).unwrap();
    let reopened = engine(&dir.path().join("new-profile"));
    invoke(&reopened, "open", json!({"path":workspace}));
    for (id, expected) in copies {
        assert_eq!(
            invoke(&reopened, "gis_table", json!({"id":id}))["rows"],
            json!([expected])
        );
    }
}

#[test]
fn selected_gis_export_keeps_raw_typed_fields_and_mixed_dimensions() {
    let dir = tempfile::tempdir().unwrap();
    let e = engine(dir.path());
    let path = dir.path().join("features.geojson");
    let geometry = json!({"type":"LineString", "coordinates":[[-73.0,40.0],[-72.0,41.0,70.5]]});
    let properties = json!({"speed":4.5, "active":false, "null":null, "object":{"list":[1,2]}});
    std::fs::write(
        &path,
        json!({"type":"FeatureCollection","features":[
            {"type":"Feature","id":"same","properties":{},"geometry":null},
            {"type":"Feature","id":"same","properties":properties,"geometry":geometry}
        ]})
        .to_string(),
    )
    .unwrap();
    let layer = invoke(&e, "gis_load", json!({"path":path}));
    let id = &layer["layer"]["id"];
    invoke(&e, "gis_set", json!({"id":id,"selected":["same/row/2"]}));
    invoke(&e, "export_selected", json!({"kind":"gis","layer":id}));
    let layers = invoke(&e, "gis_layers", json!({}));
    let copy = &layers["layers"][1];
    let read = invoke(
        &e,
        "gis_read",
        json!({"id":copy["id"],"resource":copy["entrypoint"]}),
    );
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(read["data"].as_str().unwrap())
        .unwrap();
    let exported: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(exported["features"].as_array().unwrap().len(), 1);
    assert_eq!(exported["features"][0]["id"], "same/row/2");
    assert_eq!(exported["features"][0]["geometry"], geometry);
    assert_eq!(exported["features"][0]["properties"], properties);
}

#[test]
fn projected_geotiff_can_use_optional_gdal_and_reopens_without_it() {
    use std::process::{Command, Stdio};
    if !Command::new("gdalwarp")
        .arg("--version")
        .stdout(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
    {
        eprintln!("GDAL fixture unavailable");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let projected = dir.path().join("projected.tif");
    let output = Command::new("gdalwarp")
        .args(["-q", "-t_srs", "EPSG:32610"])
        .arg(sample("overlay.tif"))
        .arg(&projected)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let e = engine(&dir.path().join("profile"));
    assert!(e.invoke("gis_load", json!({"path":projected})).is_err());
    let loaded = invoke(&e, "gis_load", json!({"path":projected,"reproject":true}));
    let layer = &loaded["layer"];
    assert_eq!(layer["format"], "geotiff");
    assert!(layer["warnings"][0].as_str().unwrap().contains("GDAL"));
    assert!(e
        .invoke(
            "gis_load",
            json!({"path":sample("events.geojson"),"reproject":true})
        )
        .is_err());
    let workspace = dir.path().join("projected.timescope");
    invoke(&e, "save", json!({"path":workspace}));
    std::fs::remove_file(projected).unwrap();
    let reopened = engine(&dir.path().join("new-profile"));
    invoke(&reopened, "open", json!({"path":workspace}));
    let layers = invoke(&reopened, "gis_layers", json!({}));
    for key in ["id", "bounds", "sha256", "warnings"] {
        assert_eq!(layers["layers"][0][key], layer[key]);
    }
    let args = json!({"id":layer["id"],"resource":layer["entrypoint"]});
    let resource = invoke(&reopened, "gis_read", args.clone());
    assert_eq!(resource["mime"], "image/png");
    assert!(
        resource["data"] == invoke(&e, "gis_read", args)["data"],
        "reopened overlay pixel bytes should be identical"
    );
}
