//! Dataset statistics and selection summaries have separate cache dependencies.
use super::*;
const HISTOGRAM_BIN: &str = "min(99,max(0,cast((e.time-?1)*100.0/(?2-?1) AS INTEGER)))";

pub(super) struct Distribution {
    pub(super) visible: usize,
    pub(super) histogram: Vec<u64>,
    pub(super) stats: Value,
    pub(super) visible_sources: BTreeMap<String, u64>,
}

impl DataStore {
    pub(super) fn cache_summary(
        &self,
        key: String,
        value: &Value,
        selected: bool,
    ) -> Result<(), String> {
        const LIMIT: usize = 8 * 1024 * 1024;
        let bytes = key.len() + serde_json::to_vec(value).map_err(err)?.len();
        if bytes > LIMIT {
            return Ok(());
        }
        let (cache, count) = if selected {
            (&self.selection_summary_cache, &self.selection_cache_bytes)
        } else {
            (&self.summary_cache, &self.summary_cache_bytes)
        };
        if cache.borrow().len() >= 4 {
            cache.borrow_mut().clear();
            count.set(0);
        }
        if self.summary_cache_bytes.get()
            + self.selection_cache_bytes.get()
            + self.dataset_summary_cache_bytes.get()
            + bytes
            > LIMIT
        {
            self.summary_cache.borrow_mut().clear();
            self.selection_summary_cache.borrow_mut().clear();
            self.summary_cache_bytes.set(0);
            self.selection_cache_bytes.set(0);
        }
        if self.dataset_summary_cache_bytes.get() + bytes > LIMIT {
            return Ok(());
        }
        cache.borrow_mut().insert(key, value.clone());
        count.set(count.get() + bytes);
        Ok(())
    }
    // These totals describe the dataset, not the current filter or selection.
    // Keep them through filter changes; clear_cache invalidates on every data edit.
    fn dataset_summary(&self) -> Result<Value, String> {
        if let Some(value) = self.dataset_summary_cache.borrow().as_ref() {
            return Ok(value.clone());
        }
        let groups = |column: &str| -> Result<Value, String> {
            let mut q = self.connection.prepare(&format!("SELECT {column},count(*) FROM events GROUP BY {column} ORDER BY {column} LIMIT 5000")).map_err(err)?;
            let rows = q
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, u64>(1)?)))
                .map_err(err)?;
            let mut value = serde_json::Map::new();
            for row in rows {
                crate::operation::check()?;
                let (k, n) = row.map_err(err)?;
                value.insert(k, json!(n));
            }
            Ok(Value::Object(value))
        };
        let value = json!({"entities":groups("entity")?,"categories":groups("category")?,"sources":groups("source")?});
        let bytes = serde_json::to_vec(&value).map_err(err)?.len();
        // Share the existing 8 MiB encoded-summary budget. Oversized dictionaries
        // remain correct, but are recomputed rather than retained.
        if bytes <= 8 * 1024 * 1024 {
            if self.summary_cache_bytes.get() + self.selection_cache_bytes.get() + bytes
                > 8 * 1024 * 1024
            {
                self.summary_cache.borrow_mut().clear();
                self.selection_summary_cache.borrow_mut().clear();
                self.summary_cache_bytes.set(0);
                self.selection_cache_bytes.set(0);
            }
            self.dataset_summary_cache.replace(Some(value.clone()));
            self.dataset_summary_cache_bytes.set(bytes);
        }
        Ok(value)
    }
    pub fn summary(&self, filter: &Filter) -> Result<Value, String> {
        self.summary_with_statistics(filter, true)
    }
    pub fn summary_with_statistics(
        &self,
        filter: &Filter,
        include_statistics: bool,
    ) -> Result<Value, String> {
        let mut result = self.base_summary(filter, include_statistics)?;
        result["selected_histogram"] = self.selected_histogram(filter)?;
        let selected = self.selected_groups()?;
        result["selected_entities"] = selected["entities"].clone();
        result["selected_sources"] = selected["sources"].clone();
        result["facets"] = self.sidebar_facets(filter)?;
        Ok(result)
    }
    // For a bounded selection SQLite can otherwise walk the entire events
    // index in GROUP BY order, even when there are no selected IDs. CROSS
    // JOIN keeps selection on the outside and probes the unique event IDs.
    // For larger sets let the planner choose the cheaper scan or sort.
    fn selected_events_sql(&self) -> &'static str {
        if self.previous_selection.borrow().len() <= 5000 {
            "selection s CROSS JOIN events e ON e.id=s.id"
        } else {
            "selection s JOIN events e ON e.id=s.id"
        }
    }
    fn sidebar_facets(&self, filter: &Filter) -> Result<Value, String> {
        let mut facets = serde_json::Map::new();
        for (kind, field) in &filter.facet_fields {
            if field == kind {
                continue;
            }
            let mut data = json!({"field":field,"counts":{},"selected":{},"limited":false});
            for selected in [false, true] {
                let key = serde_json::to_string(&(selected, field)).map_err(err)?;
                let selection_revision = if selected { self.selection_revision } else { 0 };
                let cached = self
                    .facet_cache
                    .borrow()
                    .get(&key)
                    .filter(|(data, selection, _)| {
                        *data == self.data_revision && *selection == selection_revision
                    })
                    .map(|(_, _, v)| v.clone());
                let result = if let Some(cached) = cached {
                    cached
                } else {
                    let mut args = vec![];
                    let expression = Self::facet_expression(field, &mut args);
                    let from = if selected {
                        self.selected_events_sql()
                    } else {
                        "events e"
                    };
                    let mut query = self.connection.prepare(&format!("SELECT {expression} AS facet_value,count(*) FROM {from} GROUP BY 1 ORDER BY 1 LIMIT 5001")).map_err(err)?;
                    let mut counts = serde_json::Map::new();
                    let mut limited = false;
                    let mut bytes = 0;
                    for row in query
                        .query_map(rusqlite::params_from_iter(args), |r| {
                            Ok((r.get::<_, String>(0)?, r.get::<_, u64>(1)?))
                        })
                        .map_err(err)?
                    {
                        crate::operation::check()?;
                        if counts.len() == 5000 {
                            limited = true;
                            break;
                        }
                        let (value, count) = row.map_err(err)?;
                        bytes += value.len() + 32;
                        if value.len() > 8192 || bytes > 2 * 1024 * 1024 {
                            limited = true;
                            break;
                        }
                        counts.insert(value, json!(count));
                    }
                    let result = json!({"counts":counts,"limited":limited});
                    if serde_json::to_vec(&result).map_err(err)?.len() <= 2 * 1024 * 1024 {
                        let mut cache = self.facet_cache.borrow_mut();
                        if !cache.contains_key(&key) && cache.len() >= 4 {
                            cache.clear();
                        }
                        cache.insert(
                            key,
                            (self.data_revision, selection_revision, result.clone()),
                        );
                    }
                    result
                };
                data[if selected { "selected" } else { "counts" }] = result["counts"].clone();
                data["limited"] = json!(data["limited"] == true || result["limited"] == true);
            }
            facets.insert(kind.clone(), data);
        }
        Ok(Value::Object(facets))
    }
    fn base_summary(&self, filter: &Filter, include_statistics: bool) -> Result<Value, String> {
        let key = serde_json::to_string(&(
            self.data_revision,
            if filter.selected_only {
                self.selection_revision
            } else {
                0
            },
            filter,
            include_statistics,
        ))
        .map_err(err)?;
        if let Some(v) = self.summary_cache.borrow().get(&key) {
            return Ok(v.clone());
        }
        self.summary_builds.set(self.summary_builds.get() + 1);
        let (lo, hi) = self.time_bounds()?;
        let dataset = self.dataset_summary()?;
        let timeline = if include_statistics {
            None
        } else {
            self.timeline(filter)?
        };
        let Distribution {
            visible,
            histogram,
            stats,
            visible_sources,
        } = match timeline {
            Some(index) => index.distribution(filter, lo, hi)?,
            None => self.sql_distribution(filter, include_statistics, lo, hi)?,
        };
        let layers = dataset["sources"].as_object().unwrap().iter().map(|(source,count)| json!({"source":source,"count":count,"visible":visible_sources.get(source).copied().unwrap_or(0),"enabled":!filter.hidden_sources.contains(source)})).collect::<Vec<_>>();
        let result = json!({"count":self.count()?,"visible":visible,"time_bounds":[lo,hi],"entities":dataset["entities"],"categories":dataset["categories"],"histogram":histogram,"layers":layers,"stats":stats,"category_limit":5000});
        self.cache_summary(key, &result, false)?;
        Ok(result)
    }
    fn sql_distribution(
        &self,
        filter: &Filter,
        include_statistics: bool,
        lo: f64,
        hi: f64,
    ) -> Result<Distribution, String> {
        let table = self.ordered(filter, None, "time", false)?;
        let visible = self.table_count(&table)?;
        let mut q=self.connection.prepare(&format!("SELECT min(99,cast((e.time-?1)*100.0/(?2-?1) AS INTEGER)),count(*) FROM {table} o JOIN events e ON e.r=o.r GROUP BY 1")).map_err(err)?;
        let rows = q
            .query_map(params![lo, hi], |r| {
                Ok((r.get::<_, usize>(0)?, r.get::<_, u64>(1)?))
            })
            .map_err(err)?;
        let mut histogram = vec![0u64; 100];

        for row in rows {
            let (b, n) = row.map_err(err)?;
            histogram[b] = n;
        }
        let stats = if include_statistics {
            self.statistics_builds.set(self.statistics_builds.get() + 1);
            let mut accumulator = super::statistics::SummaryAccumulator::default();
            let mut q=self.connection.prepare(&format!("SELECT e.value FROM {table} o JOIN events e ON e.r=o.r WHERE e.value IS NOT NULL ORDER BY e.r")).map_err(err)?;
            for (index, value) in q
                .query_map([], |r| r.get::<_, f64>(0))
                .map_err(err)?
                .enumerate()
            {
                if index.is_multiple_of(1024) {
                    crate::operation::check()?;
                }
                accumulator.add(value.map_err(err)?)?;
            }
            let summary = accumulator.summary(visible as u64);
            let mut stats = json!({"count":summary.count,"mean":summary.mean,"min":summary.min,"max":summary.max,"sum":summary.sum.unwrap_or(0.),"std_dev":summary.standard_deviation_population.unwrap_or(0.)});
            let n = stats["count"].as_u64().unwrap() as usize;
            let numeric = self.ordered(filter, None, "value", false)?;
            let mut q=self.connection.prepare(&format!("SELECT e.value FROM {numeric} o JOIN events e ON e.r=o.r WHERE o.pos>? AND o.pos<=? ORDER BY o.pos")).map_err(err)?;
            let skip = visible - n + (n.saturating_sub(1)) / 2;
            let middle = q
                .query_map(
                    params![
                        skip as i64,
                        (skip + if n.is_multiple_of(2) { 2 } else { 1 }) as i64
                    ],
                    |r| r.get::<_, Option<f64>>(0),
                )
                .map_err(err)?
                .filter_map(|r| r.ok().flatten())
                .collect::<Vec<_>>();
            stats["median"] = json!(if middle.is_empty() {
                0.
            } else {
                middle.iter().sum::<f64>() / middle.len() as f64
            });
            stats
        } else {
            Value::Null
        };
        let mut q=self.connection.prepare(&format!("SELECT e.source,count(*) FROM {table} o JOIN events e ON e.r=o.r GROUP BY e.source ORDER BY e.source LIMIT 5000")).map_err(err)?;
        let visible_sources = q
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, u64>(1)?)))
            .map_err(err)?
            .collect::<Result<BTreeMap<_, _>, _>>()
            .map_err(err)?;
        Ok(Distribution {
            visible,
            histogram,
            stats,
            visible_sources,
        })
    }
    // Independent of viewport/filter and bounded selection IDs: a selected row
    // must remain shaded even when its events are outside the current window.
    // Cache against selection/data changes, never per playback frame.
    fn selected_groups(&self) -> Result<Value, String> {
        if let Some((data, selection, value)) = self.selected_groups_cache.borrow().as_ref() {
            if *data == self.data_revision && *selection == self.selection_revision {
                return Ok(value.clone());
            }
        }
        let from = self.selected_events_sql();
        let groups = |column| -> Result<BTreeMap<String, u64>, String> {
            let mut query = self.connection.prepare(&format!(
                "SELECT e.{column},count(*) FROM {from} GROUP BY e.{column} ORDER BY e.{column} LIMIT 5000",
            )).map_err(err)?;
            let rows = query
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .map_err(err)?;
            rows.collect::<Result<_, _>>().map_err(err)
        };
        let value = json!({"entities":groups("entity")?, "sources":groups("source")?});
        *self.selected_groups_cache.borrow_mut() =
            Some((self.data_revision, self.selection_revision, value.clone()));
        Ok(value)
    }
    fn selected_histogram(&self, filter: &Filter) -> Result<Value, String> {
        if self.previous_selection.borrow().is_empty() {
            return Ok(json!(vec![0u64; 100]));
        }
        let key = serde_json::to_string(&(self.data_revision, self.selection_revision, filter))
            .map_err(err)?;
        if let Some(v) = self.selection_summary_cache.borrow().get(&key) {
            return Ok(v.clone());
        }
        let (lo, hi) = self.time_bounds()?;
        let (clause, conditions) = Self::where_sql(filter, None);
        let mut parameters = vec![SqlValue::Real(lo), SqlValue::Real(hi)];
        parameters.extend(conditions);
        let mut q=self.connection.prepare(&format!("SELECT min(99,cast((e.time-?1)*100.0/(?2-?1) AS INTEGER)),count(*) FROM events e WHERE e.id IN (SELECT id FROM selection) AND {clause} GROUP BY 1")).map_err(err)?;
        let mut histogram = vec![0u64; 100];
        for row in q
            .query_map(rusqlite::params_from_iter(parameters), |r| {
                Ok((r.get::<_, usize>(0)?, r.get::<_, u64>(1)?))
            })
            .map_err(err)?
        {
            let (bin, count) = row.map_err(err)?;
            histogram[bin] = count;
        }
        let result = json!(histogram);
        self.cache_summary(key, &result, true)?;
        Ok(result)
    }
    pub(crate) fn histogram_members(
        &self,
        table: &str,
        lo: f64,
        hi: f64,
        bin: u64,
    ) -> Result<std::collections::BTreeSet<u64>, String> {
        let mut query = self
            .connection
            .prepare(&format!(
                "SELECT e.id FROM {table} o JOIN events e ON e.r=o.r WHERE {HISTOGRAM_BIN}=?3"
            ))
            .map_err(err)?;
        let ids = query
            .query_map(params![lo, hi.max(lo + f64::EPSILON), bin], |row| {
                row.get::<_, String>(0)
            })
            .map_err(err)?;
        ids.map(|id| id.map_err(err)?.parse().map_err(err))
            .collect()
    }
    pub fn histogram_in_range(&self, filter: &Filter, lo: f64, hi: f64) -> Result<Value, String> {
        let key = serde_json::to_string(&(
            "gis-global-time",
            self.data_revision,
            self.selection_revision,
            filter,
            lo,
            hi,
        ))
        .map_err(err)?;
        if let Some(hit) = self.selection_summary_cache.borrow().get(&key) {
            return Ok(hit.clone());
        }
        let table = self.ordered(filter, None, "time", false)?;
        let sql=format!("SELECT {HISTOGRAM_BIN},count(*),sum(EXISTS(SELECT 1 FROM selection s WHERE s.id=e.id)) FROM {table} o JOIN events e ON e.r=o.r GROUP BY 1");
        let mut q = self.connection.prepare(&sql).map_err(err)?;
        let mut rows = q
            .query(params![lo, hi.max(lo + f64::EPSILON)])
            .map_err(err)?;
        let mut counts = vec![0u64; 100];
        let mut selected = vec![0u64; 100];
        while let Some(row) = rows.next().map_err(err)? {
            let index: usize = row.get(0).map_err(err)?;
            counts[index] = row.get(1).map_err(err)?;
            selected[index] = row.get(2).map_err(err)?;
        }
        let result = json!({"histogram":counts,"selected_histogram":selected});
        self.cache_summary(key, &result, true)?;
        Ok(result)
    }
    pub fn compact_summary(&self, filter: &Filter) -> Result<Value, String> {
        if let Some(index) = self.timeline(filter)? {
            return Ok(
                json!({"count":self.count()?,"visible":index.count(filter),"time_bounds":self.time_bounds()?}),
            );
        }
        let (clause, args) = Self::where_sql(filter, None);
        let count: usize = self
            .connection
            .query_row(
                &format!("SELECT count(*) FROM events e WHERE {clause}"),
                rusqlite::params_from_iter(args),
                |r| r.get(0),
            )
            .map_err(err)?;
        Ok(json!({"count":self.count()?,"visible":count,"time_bounds":self.time_bounds()?}))
    }
}
