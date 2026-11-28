use chronoscope::{
    display::{DensityShape, DisplayOptions, GridRequest},
    model::*,
    store::DataStore,
};
use std::collections::BTreeSet;

#[test]
fn adaptive_point_viewports_match_indexed_queries() {
    check_viewports(false);
}

#[test]
fn mixed_geometry_viewports_preserve_indexed_intersections() {
    check_viewports(true);
}

fn check_viewports(with_geometry: bool) {
    let dir = tempfile::tempdir().unwrap();
    let mut store = DataStore::new(dir.path()).unwrap();
    let template = chronoscope::demo::dataset().events.remove(0);
    let mut events = (0..240)
        .map(|i| {
            let mut e = template.clone();
            e.id = 9_007_199_254_740_993 + i;
            e.entity = format!("entity-{}", i % 4);
            e.source = format!("source-{}", i % 3);
            e.category = format!("category-{}", i % 2);
            e.label = format!("needle-{i}");
            e.time = 1_700_000_000. + i as f64;
            e.end = Some(e.time + 30.);
            e.lat = Some((i % 179) as f64 - 89.);
            e.lon = Some((i % 359) as f64 - 179.);
            e.geometry_wkt = None;
            e.location_kind = None;
            if i % 17 == 0 {
                e.lat = None;
                e.lon = None;
            }
            e
        })
        .collect::<Vec<_>>();
    events[2].lat = Some(90.);
    events[2].lon = Some(180.);
    events[4].lat = Some(-90.);
    events[4].lon = Some(-180.);
    for (i, wkt) in [
        "LINESTRING(-80 0,80 0)",
        "POLYGON((-20 -20,20 -20,20 20,-20 20,-20 -20),(-5 -5,-5 5,5 5,5 -5,-5 -5))",
        "POINT(180 90)",
        "MULTILINESTRING((179 -10,180 0),(-180 0,-179 10))",
        "POINT(-180 -90)",
    ]
    .iter()
    .enumerate()
    {
        if !with_geometry {
            break;
        }
        events[i].geometry_wkt = Some((*wkt).into());
        if !wkt.starts_with("POINT(") {
            events[i].lat = None;
            events[i].lon = None;
        }
    }
    store.load_events(events.clone()).unwrap();
    let selected: BTreeSet<_> = events.iter().step_by(5).map(|e| e.id).collect();
    store.selection_changed(&selected).unwrap();
    let viewports = [
        GeoBounds {
            west: -180.,
            south: -90.,
            east: 180.,
            north: 90.,
        },
        GeoBounds {
            west: -1.,
            south: -1.,
            east: 1.,
            north: 1.,
        },
        GeoBounds {
            west: 178.,
            south: -90.,
            east: -178.,
            north: 90.,
        },
        GeoBounds {
            west: -180.,
            south: 85.,
            east: 180.,
            north: 90.,
        },
        GeoBounds {
            west: -120.,
            south: -60.,
            east: 20.,
            north: 80.,
        },
    ];
    let filters = [
        Filter::default(),
        Filter {
            start: Some(1_700_000_010.),
            end: Some(1_700_000_120.),
            ..Filter::default()
        },
        Filter {
            selected_only: true,
            ..Filter::default()
        },
        Filter {
            search: "needle".into(),
            hidden_sources: BTreeSet::from(["source-1".into()]),
            ..Filter::default()
        },
        Filter {
            bounds: Some(viewports[4].clone()),
            ..Filter::default()
        },
    ];
    for filter in &filters {
        for viewport in &viewports {
            // Reference retains the original RTree IN and exact WKT intersection.
            let (base, mut args) = DataStore::where_sql(filter, None);
            let (spatial, extra) = DataStore::where_sql(
                &Filter {
                    bounds: Some(viewport.clone()),
                    ..Filter::default()
                },
                None,
            );
            args.extend(extra);
            let sql = format!(
                "SELECT e.id FROM events e WHERE ({base}) AND ({spatial}) ORDER BY e.time,e.id_key"
            );
            let expected = store
                .connection
                .prepare(&sql)
                .unwrap()
                .query_map(rusqlite::params_from_iter(&args), |r| r.get::<_, String>(0))
                .unwrap()
                .map(|r| r.unwrap().parse::<u64>().unwrap())
                .collect::<Vec<_>>();
            let table = store
                .ordered_with_bounds(filter, None, "time", false, Some(viewport))
                .unwrap();
            assert_eq!(
                store.ids(&table).unwrap(),
                expected,
                "{filter:?}, {viewport:?}"
            );
            let count:usize=store.connection.query_row(&format!("SELECT count(*) FROM events e WHERE ({base}) AND ({spatial}) AND e.lat IS NOT NULL AND e.lon IS NOT NULL"),rusqlite::params_from_iter(&args),|r|r.get(0)).unwrap();
            for shape in [DensityShape::Square, DensityShape::Hexagon] {
                let packet = store
                    .display_grid(
                        filter,
                        Some(viewport),
                        GridRequest {
                            shape,
                            level: 4,
                            minutes: 0,
                            partition: "all",
                            weight: "count",
                            limit: 4000,
                        },
                    )
                    .unwrap();
                assert_eq!(packet.count, count);
                let cells: Vec<_> = packet.bins.iter().map(|bin| bin.cell.clone()).collect();
                let union = store.display_members(filter, None, &cells).unwrap();
                assert_eq!(union.len(), count);
                for bin in packet.bins {
                    let members = store
                        .display_members(filter, None, std::slice::from_ref(&bin.cell))
                        .unwrap();
                    assert_eq!(members.len(), bin.count);
                    assert_eq!(members.intersection(&selected).count(), bin.selected_count);
                    let (cell_filter, mut cell_args) =
                        DataStore::display_cell_sql(&bin.cell).unwrap();
                    let mut scoped_args = args.clone();
                    scoped_args.append(&mut cell_args);
                    let table_ids = store.connection.prepare(&format!("SELECT e.id FROM events e WHERE ({base}) AND ({spatial}) AND ({cell_filter})"))
                        .unwrap().query_map(rusqlite::params_from_iter(&scoped_args), |r| r.get::<_, String>(0))
                        .unwrap().map(|id| id.unwrap().parse::<u64>().unwrap()).collect::<BTreeSet<_>>();
                    assert_eq!(table_ids, members);
                }
            }
        }
    }
}

#[test]
fn h3_density_matches_reference_index_and_retains_pentagons() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = DataStore::new(dir.path()).unwrap();
    let template = chronoscope::demo::dataset().events.remove(0);
    let pentagon = h3o::Resolution::Two.pentagons().next().unwrap();
    let center = h3o::LatLng::from(pentagon);
    let points = [
        (45., 40.),
        (center.lat(), center.lng()),
        (10., -180.),
        (10., 180.),
    ];
    let events: Vec<_> = points
        .into_iter()
        .enumerate()
        .map(|(i, (lat, lon))| {
            let mut event = template.clone();
            event.id = i as u64 + 1;
            event.lat = Some(lat);
            event.lon = Some(lon);
            event.geometry_wkt = None;
            event.location_kind = None;
            event
        })
        .collect();
    store.load_events(events).unwrap();
    let packet = store
        .display_grid(
            &Filter::default(),
            None,
            GridRequest {
                shape: DensityShape::Hexagon,
                level: 2,
                minutes: 0,
                partition: "all",
                weight: "count",
                limit: 4000,
            },
        )
        .unwrap();
    assert_eq!(packet.count, 4);
    assert_eq!(packet.bins.len(), 3);
    // The H3 docs use this coordinate pair and resolution as a worked example.
    let reference = packet
        .bins
        .iter()
        .find(|bin| bin.cell.hex_id.as_deref() == Some("822d57fffffffff"))
        .unwrap();
    assert_eq!(reference.boundary.as_ref().unwrap().len(), 6);
    let polar_exception = packet
        .bins
        .iter()
        .find(|bin| bin.cell.hex_id.as_ref() == Some(&pentagon.to_string()))
        .unwrap();
    assert_eq!(polar_exception.count, 1);
    let seam = packet.bins.iter().find(|bin| bin.count == 2).unwrap();
    assert_eq!(
        store
            .display_members(&Filter::default(), None, std::slice::from_ref(&seam.cell))
            .unwrap(),
        BTreeSet::from([3, 4])
    );
    let options: DisplayOptions = serde_json::from_str(r#"{"mode":"density"}"#).unwrap();
    assert_eq!(options.density_shape, DensityShape::Square);
}
