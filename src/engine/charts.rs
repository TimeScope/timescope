use super::*;
use crate::{analytics::Input, charts};
impl Engine {
    pub(super) fn chart_read(&self, args: &Value) -> Result<(Input, charts::Config, u64), String> {
        let config: charts::Config = serde_json::from_value(args["config"].clone())
            .map_err(|e| format!("INVALID_ARGUMENT: {e}"))?;
        config.validate()?;
        let (read, filter, selection, revision) = {
            let (_gate, s) = self
                .lock_analysis_source(args, "CONFLICT: chart source changed; refresh the chart")?;
            let scope = json!({"apply_filter":config.scope!="all","selected_only":config.scope=="selected"});
            (
                s.store.analytics_read()?,
                query_filter(&s.project, &scope, true)?,
                s.project.selected.clone(),
                s.revision,
            )
        };
        let mut plan = config.plan();
        let numeric_y = config.aggregate != "count"
            || ["scatter", "histogram", "boxplot"].contains(&config.kind.as_str());
        if (config.kind != "histogram" && config.x == "value")
            || (numeric_y && (config.y == "value" || config.y2 == "value"))
        {
            for name in ["value_unit", "value_description"] {
                if crate::store::attribute_exists(&read.connection, name)
                    .map_err(|e| e.to_string())?
                {
                    plan.parameters["fields"]
                        .as_array_mut()
                        .unwrap()
                        .push(json!(format!("attribute:{name}")));
                }
            }
        }
        let input = Input::build(read, &filter, config.source.as_deref(), &selection, &plan)?;
        Ok((input, config, revision))
    }
    pub(super) fn chart_invoke(&self, args: Value) -> Result<Value, String> {
        let _worker = crate::operation::cancellable_lock(&self.analytics_worker, || {
            "Analytics worker unavailable".to_owned()
        })?;
        let (input, config, revision) = self.chart_read(&args)?;
        serde_json::to_value(charts::report(&input, config, revision)?).map_err(|e| e.to_string())
    }
    pub(super) fn chart_members(&self, args: &Value) -> Result<(BTreeSet<u64>, u64), String> {
        let _worker = crate::operation::cancellable_lock(&self.analytics_worker, || {
            "Analytics worker unavailable".to_owned()
        })?;
        let (input, config, revision) = self.chart_read(args)?;
        let ids = charts::members(
            &input,
            &config,
            args["chart_marks"]
                .as_array()
                .ok_or("INVALID_ARGUMENT: chart_marks required")?,
        )?;
        Ok((ids, revision))
    }
}
