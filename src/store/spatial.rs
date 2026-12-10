//! Choose spatial pruning without changing exact point/geometry predicates.
use super::*;
use rusqlite::params_from_iter;
use std::collections::BTreeSet;

impl DataStore {
    pub(crate) fn radius_ids(
        &self,
        filter: &Filter,
        source: Option<&str>,
        center: (f64, f64),
        meters: f64,
    ) -> Result<BTreeSet<u64>, String> {
        let (latitude, longitude) = center;
        // WGS84's meridional and prime-vertical radii are both at least this
        // large everywhere. The spherical cap therefore encloses the exact
        // ellipsoidal search, with a small margin for floating-point rounding.
        let angle = meters / 6_335_439.0 + 1e-12;
        let degrees = angle.to_degrees();
        let south = (latitude - degrees).max(-90.0);
        let north = (latitude + degrees).min(90.0);
        let (scope, mut args) = Self::where_sql(filter, source);
        let mut sql = format!("SELECT e.id,e.lat,e.lon FROM events e WHERE ({scope}) AND e.lat IS NOT NULL AND e.lon IS NOT NULL");
        if south > -90.0 || north < 90.0 {
            // The RTree indexes geometry envelopes. A polygon's derived center
            // can fall outside its indexed envelope, so include geometry rows
            // through the existing partial index and test their stored centers.
            let mut bind = |value| {
                args.push(SqlValue::Real(value));
                format!("?{}", args.len())
            };
            let (low, high) = (bind(south), bind(north));
            let latitudes = format!("lat_max>={low} AND lat_min<={high}");
            let mut spatial = format!("SELECT r FROM spatial WHERE {latitudes}");
            let mut location = format!("lat>={low} AND lat<={high}");
            if south > -90.0 && north < 90.0 {
                let half_width = (angle.sin() / latitude.to_radians().cos())
                    .clamp(0.0, 1.0)
                    .asin()
                    .to_degrees();
                let normalize = |lon: f64| (lon + 180.0).rem_euclid(360.0) - 180.0;
                let (west, east) = (
                    normalize(longitude - half_width),
                    normalize(longitude + half_width),
                );
                let (left, right) = (bind(west), bind(east));
                if west <= east {
                    spatial.push_str(&format!(" AND lon_max>={left} AND lon_min<={right}"));
                    location.push_str(&format!(" AND lon>={left} AND lon<={right}"));
                } else {
                    // Separate ranges let SQLite constrain the RTree on both axes.
                    spatial.push_str(&format!(" AND lon_max>={left} UNION ALL SELECT r FROM spatial WHERE {latitudes} AND lon_min<={right}"));
                    location.push_str(&format!(" AND (lon>={left} OR lon<={right})"));
                }
            }
            sql.push_str(&format!(" AND e.r IN ({spatial}"));
            if self.has_geometries()? {
                sql.push_str(&format!(" UNION ALL SELECT r FROM events INDEXED BY events_geometry WHERE geometry_wkt IS NOT NULL AND {location}"));
            }
            sql.push(')');
        }
        let mut statement = self.connection.prepare(&sql).map_err(err)?;
        let mut rows = statement.query(params_from_iter(args)).map_err(err)?;
        let mut ids = BTreeSet::new();
        while let Some(row) = rows.next().map_err(err)? {
            crate::operation::check()?;
            let point = (row.get(1).map_err(err)?, row.get(2).map_err(err)?);
            if crate::analysis::geodesic_distance(center, point) <= meters {
                let id: String = row.get(0).map_err(err)?;
                ids.insert(id.parse().map_err(err)?);
            }
        }
        Ok(ids)
    }

    pub(super) fn viewport_sql(
        &self,
        bounds: &GeoBounds,
    ) -> Result<(String, Vec<SqlValue>), String> {
        let key = serde_json::to_string(bounds).map_err(err)?;
        let cached = self.viewport_plan_cache.borrow().get(&key).copied();
        let use_index = if let Some(use_index) = cached {
            use_index
        } else {
            // A broad RTree IN materializes/sorts many rowids before SQLite can
            // use a selective time index. Probe only up to a quarter of the data,
            // then retain the exact predicates without this redundant prefilter.
            // Narrow views keep the RTree. Cache at most 32 viewport decisions;
            // clear_cache invalidates them after data edits, imports and Undo.
            // Complex shapes retain the existing path: testing every geometry
            // directly can be expensive even at broad map scales.
            let use_index = self.has_geometries()? || self.viewport_index_is_selective(bounds)?;
            let mut cache = self.viewport_plan_cache.borrow_mut();
            if cache.len() >= 32 {
                cache.clear();
            }
            cache.insert(key, use_index);
            use_index
        };
        Ok(Self::where_sql_with_spatial_index(
            &Filter {
                bounds: Some(bounds.clone()),
                ..Filter::default()
            },
            None,
            use_index,
        ))
    }

    fn viewport_index_is_selective(&self, bounds: &GeoBounds) -> Result<bool, String> {
        let threshold = (self.count()? / 4).max(1);
        let longitude = if bounds.west <= bounds.east {
            "lon_max>=? AND lon_min<=?"
        } else {
            "(lon_max>=? OR lon_min<=?)"
        };
        let sql = format!("SELECT count(*) FROM (SELECT r FROM spatial WHERE lat_max>=? AND lat_min<=? AND {longitude} LIMIT ?)");
        let candidates: usize = self
            .connection
            .query_row(
                &sql,
                params![
                    bounds.south,
                    bounds.north,
                    bounds.west,
                    bounds.east,
                    threshold
                ],
                |row| row.get(0),
            )
            .map_err(err)?;
        Ok(candidates < threshold)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn viewport_plan_uses_density_and_invalidates_after_data_changes() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = DataStore::new(dir.path()).unwrap();
        let mut events = point_events();
        store.load_events(events.clone()).unwrap();
        let bounds = GeoBounds {
            west: -1.,
            south: -1.,
            east: 1.,
            north: 1.,
        };
        assert!(!store
            .viewport_sql(&bounds)
            .unwrap()
            .0
            .contains("SELECT r FROM spatial"));
        events[0].geometry_wkt = Some("LINESTRING(-1 -1,1 1)".into());
        events[0].lat = None;
        events[0].lon = None;
        store.load_events(events.clone()).unwrap();
        assert!(store
            .viewport_sql(&bounds)
            .unwrap()
            .0
            .contains("SELECT r FROM spatial"));
        events[0].geometry_wkt = None;
        for event in &mut events {
            event.lat = Some(45.);
            event.lon = Some(45.);
        }
        store.load_events(events).unwrap();
        assert!(store.viewport_plan_cache.borrow().is_empty());
        assert!(store
            .viewport_sql(&bounds)
            .unwrap()
            .0
            .contains("SELECT r FROM spatial"));
        for i in 0..40 {
            store
                .viewport_sql(&GeoBounds {
                    west: -1.,
                    south: -1.,
                    east: 1. + i as f64,
                    north: 1.,
                })
                .unwrap();
        }
        assert!(store.viewport_plan_cache.borrow().len() <= 32);
    }
    fn point_events() -> Vec<Event> {
        let template = crate::demo::dataset().events.remove(0);
        (0..8)
            .map(|i| {
                let mut event = template.clone();
                event.id = i + 1;
                event.lat = Some(0.);
                event.lon = Some(0.);
                event.geometry_wkt = None;
                event
            })
            .collect()
    }
}
