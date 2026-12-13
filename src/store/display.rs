use super::*;
use crate::display::{Bin, Cell as DisplayCell, DensityShape, Packet};
use std::collections::BTreeSet;
pub(super) fn register(c: &Connection) -> Result<(), String> {
    use rusqlite::functions::FunctionFlags as F;
    for (name, is_x) in [("display_x", true), ("display_y", false)] {
        c.create_scalar_function(name, 2, F::SQLITE_DETERMINISTIC, move |ctx| {
            let value: f64 = ctx.get(0)?;
            let level: u8 = ctx.get(1)?;
            if level > 24 {
                return Err(rusqlite::Error::UserFunctionError(
                    "Invalid display level".into(),
                ));
            }
            Ok(if is_x {
                crate::display::tile_x(value, level)
            } else {
                crate::display::tile_y(value, level)
            })
        })
        .map_err(err)?;
    }
    c.create_scalar_function("display_hex", 3, F::SQLITE_DETERMINISTIC, |ctx| {
        let invalid =
            || rusqlite::Error::UserFunctionError("Invalid H3 coordinates or resolution".into());
        let resolution = h3o::Resolution::try_from(ctx.get::<u8>(2)?).map_err(|_| invalid())?;
        let latitude = ctx.get::<f64>(0)?;
        // Make the two representations of the date line identical.
        let longitude = match ctx.get::<f64>(1)? {
            180. => -180.,
            longitude => longitude,
        };
        let point = h3o::LatLng::new(latitude, longitude).map_err(|_| invalid())?;
        Ok(u64::from(point.to_cell(resolution)) as i64)
    })
    .map_err(err)?;
    for (name, sine) in [("display_sin", true), ("display_cos", false)] {
        c.create_scalar_function(name, 1, F::SQLITE_DETERMINISTIC, move |ctx| {
            let value: f64 = ctx.get(0)?;
            Ok(if sine {
                value.to_radians().sin()
            } else {
                value.to_radians().cos()
            })
        })
        .map_err(err)?;
    }
    c.create_scalar_function("display_slab", 2, F::SQLITE_DETERMINISTIC, |ctx| {
        let time: f64 = ctx.get(0)?;
        let minutes: i64 = ctx.get(1)?;
        Ok(if minutes <= 0 {
            0
        } else {
            (time / (minutes * 60) as f64).floor() as i64
        })
    })
    .map_err(err)?;
    Ok(())
}
// Keep aggregation, selected counts, table queries and selections on the
// same direct index at the requested level. H3 parent cells are unsuitable
// here because geometric containment across resolutions is approximate.
fn grid_axes(shape: DensityShape, level: impl std::fmt::Display) -> (String, String) {
    match shape {
        DensityShape::Square => (
            format!("display_x(e.lon,{level})"),
            format!("display_y(e.lat,{level})"),
        ),
        DensityShape::Hexagon => (
            format!("display_hex(e.lat,e.lon,{level})"),
            "CAST(0 AS INTEGER)".into(),
        ),
    }
}

fn cell_shape(cell: &DisplayCell) -> DensityShape {
    if cell.hex_id.is_some() {
        DensityShape::Hexagon
    } else {
        DensityShape::Square
    }
}

impl DataStore {
    /// Exact union of homogeneous display cells, without thousands of SQL ORs.
    pub fn display_members(
        &self,
        filter: &Filter,
        source: Option<&str>,
        cells: &[DisplayCell],
    ) -> Result<BTreeSet<u64>, String> {
        let Some(first) = cells.first() else {
            return Ok(BTreeSet::new());
        };
        for cell in cells {
            cell.validate()?;
            if cell_shape(cell) != cell_shape(first)
                || cell.level != first.level
                || cell.time_bin_minutes != first.time_bin_minutes
                || cell.partition != first.partition
                || cell.viewport != first.viewport
            {
                return Err("INVALID_ARGUMENT: display cells must share grid, time width, partition and viewport".into());
            }
        }
        self.connection.execute_batch("CREATE TEMP TABLE IF NOT EXISTS display_picked(x INTEGER,y INTEGER,slab INTEGER,key TEXT,PRIMARY KEY(x,y,slab,key));DELETE FROM display_picked;").map_err(err)?;
        let mut insert = self
            .connection
            .prepare("INSERT OR IGNORE INTO display_picked VALUES(?,?,?,?)")
            .map_err(err)?;
        for cell in cells {
            let (x, y) = cell.grid_key()?;
            insert
                .execute(rusqlite::params![x, y, cell.slab, cell.key])
                .map_err(err)?;
        }
        let mut scoped = filter.clone();
        if first.viewport.is_some() {
            scoped.selected_only = false;
        }
        let (mut clause, mut args) = Self::where_sql(&scoped, source);
        if first.viewport.is_some() && filter.selected_only {
            clause.push_str(" AND EXISTS(SELECT 1 FROM selection s WHERE s.id=e.id)");
        }
        Self::append_display_viewport(&mut clause, &mut args, first.viewport);
        let partition = match first.partition.as_str() {
            "entity" => "e.entity",
            "source" => "e.source",
            _ => "''",
        };
        let (x, y) = grid_axes(cell_shape(first), first.level);
        let sql=format!("SELECT e.id FROM events e WHERE ({clause}) AND e.lat IS NOT NULL AND e.lon IS NOT NULL AND ({x},{y},display_slab(e.time,{}),{partition}) IN (SELECT x,y,slab,key FROM display_picked)",first.time_bin_minutes);
        let mut query = self.connection.prepare(&sql).map_err(err)?;
        let rows = query
            .query_map(rusqlite::params_from_iter(args), |r| r.get::<_, String>(0))
            .map_err(err)?;
        let mut ids = BTreeSet::new();
        for row in rows {
            ids.insert(row.map_err(err)?.parse().map_err(|_| "Invalid stored ID")?);
        }
        self.connection
            .execute("DELETE FROM display_picked", [])
            .map_err(err)?;
        Ok(ids)
    }
    fn append_display_viewport(
        sql: &mut String,
        args: &mut Vec<SqlValue>,
        bounds: Option<[f64; 4]>,
    ) {
        if let Some(bounds) = bounds {
            let filter = Filter {
                bounds: Some(GeoBounds::from(bounds)),
                ..Filter::default()
            };
            let (clause, values) = Self::where_sql(&filter, None);
            sql.push_str(&format!(" AND ({clause})"));
            args.extend(values);
        }
    }
    pub fn display_cell_sql(cell: &DisplayCell) -> Result<(String, Vec<SqlValue>), String> {
        cell.validate()?;
        let (key_x, key_y) = cell.grid_key()?;
        let (x, y) = grid_axes(cell_shape(cell), cell.level);
        let mut args = vec![
            SqlValue::Integer(key_x),
            SqlValue::Integer(key_y),
            SqlValue::Integer(cell.time_bin_minutes),
            SqlValue::Integer(cell.slab),
        ];
        let mut sql=format!("e.lat IS NOT NULL AND e.lon IS NOT NULL AND {x}=? AND {y}=? AND display_slab(e.time,?)=?");
        if cell.partition != "all" {
            sql.push_str(if cell.partition == "entity" {
                " AND e.entity=?"
            } else {
                " AND e.source=?"
            });
            args.push(SqlValue::Text(cell.key.clone()));
        }
        Self::append_display_viewport(&mut sql, &mut args, cell.viewport);
        Ok((sql, args))
    }
    pub fn display_grid(
        &self,
        filter: &Filter,
        viewport: Option<&GeoBounds>,
        request: crate::display::GridRequest<'_>,
    ) -> Result<Packet, String> {
        let crate::display::GridRequest {
            shape,
            mut level,
            mut minutes,
            partition,
            weight,
            limit,
        } = request;
        if shape == DensityShape::Hexagon && h3o::Resolution::try_from(level).is_err() {
            return Err("INVALID_ARGUMENT: H3 resolution must be between 0 and 15".into());
        }
        let key = serde_json::to_string(&(
            "display",
            self.query_stamp(filter.selected_only),
            filter,
            viewport,
            shape,
            level,
            minutes,
            partition,
            weight,
            limit,
        ))
        .map_err(err)?;
        let cached = self.summary_cache.borrow().get(&key).cloned();
        let mut packet = if let Some(cached) = cached {
            let mut p: Packet = serde_json::from_value(cached).map_err(err)?;
            p.cache_hit = true;
            p
        } else {
            let mut scoped = filter.clone();
            if viewport.is_some() {
                scoped.selected_only = false;
            }
            let (mut clause, mut args) = Self::where_sql(&scoped, None);
            if viewport.is_some() && filter.selected_only {
                clause.push_str(" AND EXISTS(SELECT 1 FROM selection s WHERE s.id=e.id)");
            }
            clause.push_str(" AND e.lat IS NOT NULL AND e.lon IS NOT NULL");
            if let Some(bounds) = viewport {
                let (sql, values) = self.viewport_sql(bounds)?;
                clause.push_str(&format!(" AND ({sql})"));
                args.extend(values);
            }
            let part = match partition {
                "entity" => "e.entity",
                "source" => "e.source",
                _ => "''",
            };
            let weighting = if weight == "value" {
                "SUM(CASE WHEN e.value>=0 THEN e.value ELSE 0 END)"
            } else {
                "CAST(COUNT(*) AS REAL)"
            };
            let timeline = if shape == DensityShape::Square
                && minutes == 0
                && weight == "count"
                && level <= 24
            {
                self.timeline(filter)?
            } else {
                None
            };
            let mut bins;
            loop {
                if let Some(index) = timeline.as_ref().filter(|_| level > 0) {
                    if let Some(result) =
                        index.square_bins(filter, viewport, level, partition, limit)?
                    {
                        bins = result;
                        break;
                    }
                    level -= 1;
                    continue;
                }
                crate::operation::check()?;
                let (x, y) = grid_axes(shape, level);
                let slab = if minutes == 0 {
                    "CAST(0 AS INTEGER)".into()
                } else {
                    format!("display_slab(e.time,{minutes})")
                };
                // H3 positions are cell centers. Square cells need their
                // event center; only the global square wraps in longitude.
                let center = match (shape, level) {
                    (DensityShape::Hexagon, _) => "",
                    (DensityShape::Square, 0) => {
                        ",AVG(e.lat),SUM(display_sin(e.lon)),SUM(display_cos(e.lon))"
                    }
                    (DensityShape::Square, _) => {
                        ",AVG(e.lat),AVG(CASE WHEN e.lon=180 THEN -180 ELSE e.lon END)"
                    }
                };
                let sql=format!("SELECT {x},{y},{slab},{part},COUNT(*),{weighting},MIN(e.time),MAX(e.time),MIN(e.id),MIN(e.lon),MIN(e.lat),MAX(e.lon),MAX(e.lat){center} FROM events e WHERE {clause} GROUP BY 1,2,3,4 ORDER BY 1,2,3,4 LIMIT {}",limit+1);
                let mut q = self.connection.prepare(&sql).map_err(err)?;
                let rows = q
                    .query_map(rusqlite::params_from_iter(&args), |r| {
                        let hex = if shape == DensityShape::Hexagon {
                            Some(h3o::CellIndex::try_from(r.get::<_, u64>(0)?).map_err(|e| {
                                rusqlite::Error::FromSqlConversionFailure(
                                    0,
                                    rusqlite::types::Type::Integer,
                                    Box::new(e),
                                )
                            })?)
                        } else {
                            None
                        };
                        let cell = DisplayCell {
                            level,
                            hex_id: hex.map(|id| id.to_string()),
                            x: if hex.is_some() { 0 } else { r.get(0)? },
                            y: r.get(1)?,
                            slab: r.get(2)?,
                            time_bin_minutes: minutes,
                            partition: partition.into(),
                            key: r.get(3)?,
                            viewport: viewport.map(|b| [b.west, b.south, b.east, b.north]),
                        };
                        let count: usize = r.get(4)?;
                        let hex_center = hex.map(h3o::LatLng::from);
                        let (boundary, bounds) = if let Some((id, center)) = hex.zip(hex_center) {
                            let center = center.lng();
                            let boundary: Vec<_> =
                                id.boundary().iter().map(|p| [p.lng(), p.lat()]).collect();
                            let mut bounds: [f64; 4] =
                                [f64::INFINITY, 90., f64::NEG_INFINITY, -90.];
                            for &[lon, lat] in &boundary {
                                let lon = center + (lon - center + 180.).rem_euclid(360.) - 180.;
                                bounds = [
                                    bounds[0].min(lon),
                                    bounds[1].min(lat),
                                    bounds[2].max(lon),
                                    bounds[3].max(lat),
                                ];
                            }
                            (Some(boundary), bounds)
                        } else {
                            (None, cell.bounds())
                        };
                        Ok(Bin {
                            cell,
                            count,
                            selected_count: 0,
                            weight: r.get(5)?,
                            first_time: r.get(6)?,
                            last_time: r.get(7)?,
                            sample_id: r.get(8)?,
                            longitude: if let Some(center) = hex_center {
                                center.lng()
                            } else if count == 1 {
                                r.get(9)?
                            } else {
                                if level == 0 {
                                    let y: f64 = r.get(14)?;
                                    let x: f64 = r.get(15)?;
                                    y.atan2(x).to_degrees()
                                } else {
                                    r.get(14)?
                                }
                            },
                            latitude: if let Some(center) = hex_center {
                                center.lat()
                            } else if count == 1 {
                                r.get(10)?
                            } else {
                                r.get(13)?
                            },
                            boundary,
                            event_bounds: [r.get(9)?, r.get(10)?, r.get(11)?, r.get(12)?],
                            bounds,
                        })
                    })
                    .map_err(err)?;
                bins = rows.collect::<Result<Vec<_>, _>>().map_err(err)?;
                if bins.len() <= limit {
                    let slabs: std::collections::BTreeSet<_> =
                        bins.iter().map(|b| b.cell.slab).collect();
                    if slabs.len() <= 32 {
                        break;
                    }
                    if minutes > 0 && minutes < 5_259_600_000 {
                        minutes = (minutes * 2).min(5_259_600_000);
                        continue;
                    }
                }
                if level > 0 {
                    level -= 1;
                } else if minutes > 0 && minutes < 5_259_600_000 {
                    minutes = (minutes * 2).min(5_259_600_000);
                } else {
                    return Err("RESOURCE_LIMIT: too many display partitions; choose All, a narrower time window or fewer sources/entities".into());
                }
            }
            if bins.iter().any(|b| !b.weight.is_finite()) {
                return Err("RESOURCE_LIMIT: display weight sum exceeds finite numeric range; choose count weighting".into());
            }
            let count = bins.iter().map(|b| b.count).sum();
            let bounds = bins.iter().map(|b| b.event_bounds).reduce(|a, b| {
                [
                    a[0].min(b[0]),
                    a[1].min(b[1]),
                    a[2].max(b[2]),
                    a[3].max(b[3]),
                ]
            });
            let p=Packet{bounds,bins,count,aggregated:count>2000,level,time_bin_minutes:minutes,cache_hit:false,revision:0,semantics:"Exact counts of matching located events in a hierarchical Web Mercator grid; edge rows include polar latitudes. UTC start-time slabs, half-open cells; +180 wraps to -180. Summaries are display positions, not measurements. Missing locations and non-point WKT are excluded. Value weights omit missing/negative values. No source records are removed.".into()};
            let mut p = p;
            if shape == DensityShape::Hexagon {
                p.semantics = "Exact counts of matching located events directly indexed into H3 cells at the reported resolution; the global grid includes pentagons and cell areas vary. UTC start-time slabs. Missing locations and non-point WKT are excluded. Value weights omit missing/negative values. No source records are removed.".into();
            }
            self.cache_summary(key, &serde_json::to_value(&p).map_err(err)?, false)?;
            p
        };
        if !self.previous_selection.borrow().is_empty() {
            // Candidate IDs are already indexed by selection. Adding an RTree
            // rowid IN here makes SQLite intersect id/rowid IN terms with a
            // nested product. Test exact point bounds after the unique-ID lookup.
            let mut selected_filter = filter.clone();
            selected_filter.bounds = None;
            selected_filter.selected_only = false;
            let (mut clause, mut args) = Self::where_sql(&selected_filter, None);
            for bounds in [filter.bounds.as_ref(), viewport].into_iter().flatten() {
                clause.push_str(if bounds.west <= bounds.east {
                    " AND e.lat>=? AND e.lat<=? AND e.lon>=? AND e.lon<=?"
                } else {
                    " AND e.lat>=? AND e.lat<=? AND (e.lon>=? OR e.lon<=?)"
                });
                args.extend(
                    [bounds.south, bounds.north, bounds.west, bounds.east].map(SqlValue::Real),
                );
            }
            let p = match partition {
                "entity" => "e.entity",
                "source" => "e.source",
                _ => "''",
            };
            let (x, y) = grid_axes(shape, packet.level);
            let sql=format!("SELECT {x},{y},display_slab(e.time,{}),{p},COUNT(*) FROM selection selected CROSS JOIN events e INDEXED BY sqlite_autoindex_events_1 ON e.id=selected.id WHERE ({clause}) AND e.lat IS NOT NULL AND e.lon IS NOT NULL GROUP BY 1,2,3,4",packet.time_bin_minutes);
            let mut q = self.connection.prepare(&sql).map_err(err)?;
            let rows = q
                .query_map(rusqlite::params_from_iter(args), |r| {
                    Ok((
                        (
                            r.get::<_, i64>(0)?,
                            r.get::<_, i64>(1)?,
                            r.get::<_, i64>(2)?,
                            r.get::<_, String>(3)?,
                        ),
                        r.get::<_, usize>(4)?,
                    ))
                })
                .map_err(err)?;
            let counts = rows.collect::<Result<BTreeMap<_, _>, _>>().map_err(err)?;
            for b in &mut packet.bins {
                let (x, y) = b.cell.grid_key()?;
                b.selected_count = counts
                    .get(&(x, y, b.cell.slab, b.cell.key.clone()))
                    .copied()
                    .unwrap_or(0);
            }
        }
        Ok(packet)
    }
}
