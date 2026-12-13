//! A bounded projection for frequently changing time windows. The database
//! remains authoritative for edits, selections, statistics and richer queries.
use super::*;
use crate::display::{tile_x, tile_y, Bin, Cell};
use std::{collections::HashMap, sync::Arc};

const MIN_ROWS: usize = 20_000;
const MAX_ROWS: usize = 1_000_000;
const MAX_NAMES: usize = 16_384;
const MAX_NAME_BYTES: usize = 2 * 1024 * 1024;
const TILE_LEVEL: u8 = 24;

#[derive(Default)]
pub(super) enum Cache {
    #[default]
    Unknown,
    Unsupported,
    Ready(Arc<Timeline>),
}

struct Point {
    time: f64,
    id: u64,
    lat: f64,
    lon: f64,
    value: Option<f64>,
    entity: u32,
    source: u32,
    x: u32,
    y: u32,
}
pub(super) struct Timeline {
    rows: Vec<Point>,
    names: Vec<String>,
}

#[derive(Default)]
struct Dictionary {
    indices: HashMap<String, u32>,
    bytes: usize,
}

impl Dictionary {
    fn intern(&mut self, name: &str) -> Option<u32> {
        if let Some(index) = self.indices.get(name) {
            return Some(*index);
        }
        self.bytes += name.len();
        if self.indices.len() >= MAX_NAMES || self.bytes > MAX_NAME_BYTES {
            return None;
        }
        let index = self.indices.len() as u32;
        self.indices.insert(name.to_owned(), index);
        Some(index)
    }
}

impl DataStore {
    pub(super) fn timeline(&self, filter: &Filter) -> Result<Option<Arc<Timeline>>, String> {
        if *filter
            != (Filter {
                start: filter.start,
                end: filter.end,
                located_only: filter.located_only,
                ..Default::default()
            })
        {
            return Ok(None);
        }
        let mut cache = self.timeline_cache.borrow_mut();
        if matches!(*cache, Cache::Unknown) {
            let count = self.count()?;
            if !(MIN_ROWS..=MAX_ROWS).contains(&count) {
                *cache = Cache::Unsupported;
            } else {
                *cache = match Timeline::read(self, count)? {
                    Some(index) => Cache::Ready(Arc::new(index)),
                    None => Cache::Unsupported,
                }
            }
        }
        Ok(match &*cache {
            Cache::Ready(index) => Some(index.clone()),
            _ => None,
        })
    }

    pub(crate) fn has_point_timeline(&self, filter: &Filter) -> Result<bool, String> {
        Ok(self.timeline(filter)?.is_some())
    }
}

impl Timeline {
    fn read(store: &DataStore, count: usize) -> Result<Option<Self>, String> {
        let mut rows = Vec::new();
        if rows.try_reserve_exact(count).is_err() {
            return Ok(None);
        }
        let mut dict = Dictionary::default();
        let mut q = store
            .connection
            .prepare(
                "SELECT id,time,lat,lon,value,entity,source,
             lat IS NOT NULL AND lon IS NOT NULL AND end IS NULL AND time=t_end
             AND geometry_wkt IS NULL AND json_extract(payload,'$.altitude') IS NULL
             AND json_extract(payload,'$.location_kind') IS NULL
             FROM events",
            )
            .map_err(err)?;
        let mut cursor = q.query([]).map_err(err)?;
        while let Some(row) = cursor.next().map_err(err)? {
            if rows.len() % 1024 == 0 {
                crate::operation::check()?;
            }
            if !row.get::<_, bool>(7).map_err(err)? || rows.len() >= count {
                return Ok(None);
            }
            let string = |i: usize| row.get_ref(i).map_err(err)?.as_str().map_err(err);
            let Some(entity) = dict.intern(string(5)?) else {
                return Ok(None);
            };
            let Some(source) = dict.intern(string(6)?) else {
                return Ok(None);
            };
            let lat = row.get(2).map_err(err)?;
            let lon = row.get(3).map_err(err)?;
            rows.push(Point {
                time: row.get(1).map_err(err)?,
                id: string(0)?.parse().map_err(err)?,
                lat,
                lon,
                value: row.get(4).map_err(err)?,
                entity,
                source,
                x: tile_x(lon, TILE_LEVEL),
                y: tile_y(lat, TILE_LEVEL),
            });
        }
        // id_key is a zero-padded decimal integer. Match the SQL tie break.
        rows.sort_unstable_by(|a, b| {
            a.time
                .partial_cmp(&b.time)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then(a.id.cmp(&b.id))
        });
        crate::operation::check()?;
        let mut names = vec![String::new(); dict.indices.len()];
        for (name, index) in dict.indices {
            names[index as usize] = name;
        }
        Ok(Some(Self { rows, names }))
    }

    fn window(&self, f: &Filter) -> &[Point] {
        let start = f
            .start
            .map_or(0, |t| self.rows.partition_point(|r| r.time < t));
        let end = f.end.map_or(self.rows.len(), |t| {
            self.rows.partition_point(|r| r.time <= t)
        });
        &self.rows[start.min(end)..end]
    }
    pub(super) fn count(&self, f: &Filter) -> usize {
        self.window(f).len()
    }

    pub(super) fn distribution(
        &self,
        filter: &Filter,
        lo: f64,
        hi: f64,
    ) -> Result<super::summary::Distribution, String> {
        let rows = self.window(filter);
        let mut counts = vec![0u64; self.names.len()];
        let mut histogram = vec![0u64; 100];
        for batch in rows.chunks(4096) {
            crate::operation::check()?;
            for p in batch {
                histogram[(((p.time - lo) * 100. / (hi - lo)) as usize).min(99)] += 1;
                counts[p.source as usize] += 1;
            }
        }
        let sources = counts
            .into_iter()
            .enumerate()
            .filter(|(_, n)| *n > 0)
            .map(|(i, n)| (self.names[i].clone(), n))
            .collect::<BTreeMap<_, _>>();
        Ok(super::summary::Distribution {
            visible: rows.len(),
            histogram,
            stats: Value::Null,
            visible_sources: sources.into_iter().take(5000).collect(),
        })
    }

    pub(super) fn sample(
        &self,
        filter: &Filter,
        budget: usize,
        viewport: Option<&GeoBounds>,
    ) -> Result<(Vec<Event>, usize), String> {
        let rows = self.window(filter);
        let mut indices = Vec::new();
        if let Some(bounds) = viewport {
            for (i, p) in rows.iter().enumerate() {
                if i % 4096 == 0 {
                    crate::operation::check()?;
                }
                if bounds.contains(p.lat, p.lon) {
                    indices.push(i as u32)
                }
            }
        }
        let count = if viewport.is_some() {
            indices.len()
        } else {
            rows.len()
        };
        let n = count.min(budget);
        let mut events = Vec::with_capacity(n);
        for i in 0..n {
            if i % 1024 == 0 {
                crate::operation::check()?;
            }
            let rank = i * (count - 1) / n.saturating_sub(1).max(1);
            let p = &rows[if viewport.is_some() {
                indices[rank] as usize
            } else {
                rank
            }];
            events.push(Event {
                id: p.id,
                entity: self.names[p.entity as usize].clone(),
                time: p.time,
                lat: Some(p.lat),
                lon: Some(p.lon),
                value: p.value,
                end: None,
                altitude: None,
                location_kind: None,
                category: String::new(),
                label: String::new(),
                related_to: String::new(),
                attrs: BTreeMap::new(),
                tags: Default::default(),
                note: String::new(),
                source: String::new(),
                source_row: 0,
                geometry_wkt: None,
                mgrs_precision: None,
            });
        }
        Ok((events, count))
    }

    // A new distinct cell cannot disappear. Stop as soon as coarsening is
    // inevitable, and keep the existing level/budget policy in display_grid.
    pub(super) fn square_bins(
        &self,
        filter: &Filter,
        viewport: Option<&GeoBounds>,
        level: u8,
        partition: &str,
        limit: usize,
    ) -> Result<Option<Vec<Bin>>, String> {
        let mut cells = HashMap::new();
        let shift = TILE_LEVEL - level;
        let mut id = String::with_capacity(20);
        for batch in self.window(filter).chunks(4096) {
            crate::operation::check()?;
            for p in batch {
                if viewport.is_some_and(|v| !v.contains(p.lat, p.lon)) {
                    continue;
                }
                let (x, y) = (p.x >> shift, p.y >> shift);
                let group = match partition {
                    "entity" => Some(p.entity),
                    "source" => Some(p.source),
                    _ => None,
                };
                let bin = cells.entry((x, y, group)).or_insert_with(|| {
                    let cell = Cell {
                        level,
                        x,
                        y,
                        hex_id: None,
                        slab: 0,
                        time_bin_minutes: 0,
                        partition: partition.into(),
                        key: group
                            .map(|i| self.names[i as usize].clone())
                            .unwrap_or_default(),
                        viewport: viewport.map(|b| [b.west, b.south, b.east, b.north]),
                    };
                    Bin {
                        bounds: cell.bounds(),
                        cell,
                        count: 0,
                        selected_count: 0,
                        weight: 0.,
                        first_time: p.time,
                        last_time: p.time,
                        sample_id: p.id.to_string(),
                        latitude: 0.,
                        longitude: 0.,
                        boundary: None,
                        event_bounds: [p.lon, p.lat, p.lon, p.lat],
                    }
                });
                bin.count += 1;
                bin.last_time = p.time;
                // MIN(id) uses SQLite TEXT order, even across digit lengths.
                id.clear();
                if bin.count > 1 {
                    use std::fmt::Write;
                    write!(id, "{}", p.id).unwrap();
                    if id < bin.sample_id {
                        bin.sample_id.clone_from(&id);
                    }
                }
                bin.latitude += p.lat;
                bin.longitude += if p.lon == 180. { -180. } else { p.lon };
                let b = &mut bin.event_bounds;
                *b = [
                    b[0].min(p.lon),
                    b[1].min(p.lat),
                    b[2].max(p.lon),
                    b[3].max(p.lat),
                ];
                if cells.len() > limit {
                    return Ok(None);
                }
            }
        }
        let mut bins: Vec<_> = cells.into_values().collect();
        for bin in &mut bins {
            bin.weight = bin.count as f64;
            bin.latitude /= bin.weight;
            bin.longitude = if bin.count == 1 {
                bin.event_bounds[0]
            } else {
                bin.longitude / bin.weight
            };
        }
        bins.sort_unstable_by(|a, b| {
            (a.cell.x, a.cell.y, &a.cell.key).cmp(&(b.cell.x, b.cell.y, &b.cell.key))
        });
        Ok(Some(bins))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::display::{DensityShape, GridRequest};

    #[test]
    fn windows_samples_and_clusters_match_sql() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = DataStore::new(dir.path()).unwrap();
        let template = crate::demo::dataset().events.remove(0);
        let events = (0..MIN_ROWS)
            .map(|i| {
                let mut e = template.clone();
                e.id = (i + 1) as u64;
                e.entity = format!("track{}", i % 4);
                e.source = format!("file{}", i % 3);
                e.time = 1700000000. + (i % 101) as f64;
                e.value = (i % 2 == 0).then_some((i % 13) as f64);
                e.lat = Some([0., 89., -89., 40., -40.][i % 5]);
                e.lon = Some([180., -180., -179., 179., 0., 12.][i % 6]);
                e.end = None;
                e.altitude = None;
                e.geometry_wkt = None;
                e.location_kind = None;
                e
            })
            .collect::<Vec<_>>();
        store.load_bundled_events(&events).unwrap();
        store
            .selection_changed(&[1, 3, 17, 20, 231, 1002].into_iter().collect())
            .unwrap();
        let f = Filter {
            start: Some(1700000010.),
            end: Some(1700000090.),
            ..Default::default()
        };
        let wrapped = GeoBounds {
            west: 178.,
            east: -178.,
            south: -85.,
            north: 85.,
        };
        let query = |db: &DataStore| {
            let mut results = vec![
                db.summary_with_statistics(&f, false).unwrap(),
                db.compact_summary(&f).unwrap(),
            ];
            for bounds in [None, Some(&wrapped)] {
                for budget in [39, 20000] {
                    results.push(json!(db.render_viewport(&f, budget, bounds).unwrap()));
                }
                for partition in ["all", "source", "entity"] {
                    results.push(json!(db
                        .display_grid(
                            &f,
                            bounds,
                            GridRequest {
                                shape: DensityShape::Square,
                                level: 10,
                                minutes: 0,
                                partition,
                                weight: "count",
                                limit: 48
                            }
                        )
                        .unwrap()));
                }
            }
            results
        };
        let fast = query(&store);
        assert!(store.has_point_timeline(&f).unwrap());
        assert!(!store
            .has_point_timeline(&Filter {
                selected_only: true,
                ..Default::default()
            })
            .unwrap());
        assert!(!store
            .has_point_timeline(&Filter {
                search: "x".into(),
                ..Default::default()
            })
            .unwrap());
        store.clear_cache().unwrap();
        store.timeline_cache.replace(Cache::Unsupported);
        assert_eq!(fast, query(&store));
        store.changed().unwrap();
        assert!(store.has_point_timeline(&f).unwrap());
        store
            .connection
            .execute("UPDATE events SET end=time+1,t_end=time+1 WHERE r=1", [])
            .unwrap();
        store.changed().unwrap();
        assert!(!store.has_point_timeline(&f).unwrap());
        store
            .connection
            .execute(
                "UPDATE events SET end=NULL,t_end=time,lat=NULL,lon=NULL WHERE r=1",
                [],
            )
            .unwrap();
        store.changed().unwrap();
        assert!(!store.has_point_timeline(&f).unwrap());
    }
}
