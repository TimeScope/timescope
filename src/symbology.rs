//! Portable event-layer symbol rules and their compact render representation.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MarkerShape {
    Circle = 1,
    Square,
    Diamond,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct MarkerSymbol {
    color: String,
    shape: MarkerShape,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
pub enum LayerStyle {
    Single {
        symbol: MarkerSymbol,
    },
    Categories {
        field: String,
        classes: BTreeMap<String, MarkerSymbol>,
        other: MarkerSymbol,
    },
    Ramp {
        field: String,
        minimum: f64,
        maximum: f64,
        colors: [String; 3],
        shape: MarkerShape,
    },
}

pub type LayerStyles = BTreeMap<String, LayerStyle>;

fn rgb(text: &str) -> Option<u32> {
    let hex = text.strip_prefix('#')?;
    (hex.len() == 6 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| u32::from_str_radix(hex, 16).ok())
        .flatten()
}

const MISSING: u32 = 0x707986;

fn valid_field(field: &str, canonical: &[&str]) -> bool {
    canonical.contains(&field)
        || field
            .strip_prefix("attribute:")
            .is_some_and(|key| !key.is_empty() && key.len() <= 8192)
}

impl LayerStyle {
    pub fn validate(&self) -> bool {
        match self {
            Self::Single { symbol } => rgb(&symbol.color).is_some(),
            Self::Categories {
                field,
                classes,
                other,
            } => {
                valid_field(field, &["entity", "category"])
                    && classes.len() <= 12
                    && rgb(&other.color).is_some()
                    && classes.iter().all(|(key, symbol)| {
                        !key.is_empty() && key.len() <= 8192 && rgb(&symbol.color).is_some()
                    })
            }
            Self::Ramp {
                field,
                minimum,
                maximum,
                colors,
                ..
            } => {
                valid_field(field, &["value", "lat", "lon", "altitude_m"])
                    && minimum.is_finite()
                    && maximum.is_finite()
                    && minimum < maximum
                    && colors.iter().all(|color| rgb(color).is_some())
            }
        }
    }

    pub fn field(&self) -> &str {
        match self {
            Self::Single { .. } => "",
            Self::Categories { field, .. } | Self::Ramp { field, .. } => field,
        }
    }

    /// Zero represents entity defaults in render packets. Styled colors are RGB
    /// in the low 24 bits with the marker shape in the high byte.
    pub fn code(&self, text: Option<&str>, number: Option<f64>) -> u32 {
        let (shape, color) = match self {
            Self::Single { symbol } => (symbol.shape, rgb(&symbol.color).unwrap_or(MISSING)),
            Self::Categories { classes, other, .. } => match text.filter(|s| !s.is_empty()) {
                Some(text) => {
                    let symbol = classes.get(text).unwrap_or(other);
                    (symbol.shape, rgb(&symbol.color).unwrap_or(MISSING))
                }
                None => (other.shape, MISSING),
            },
            Self::Ramp {
                minimum,
                maximum,
                colors,
                shape,
                ..
            } => {
                let color = number.filter(|n| n.is_finite()).map_or(MISSING, |n| {
                    let n = n.clamp(*minimum, *maximum);
                    let width = maximum - minimum;
                    let fraction = if width.is_finite() {
                        (n - minimum) / width
                    } else {
                        (n * 0.5 - minimum * 0.5) / (maximum * 0.5 - minimum * 0.5)
                    };
                    let index = usize::from(fraction >= 0.5);
                    let mix = fraction * 2.0 - index as f64;
                    let from = rgb(&colors[index]).unwrap_or(MISSING);
                    let to = rgb(&colors[index + 1]).unwrap_or(MISSING);
                    [16, 8, 0].into_iter().fold(0, |result, shift| {
                        let a = ((from >> shift) & 255) as f64;
                        let b = ((to >> shift) & 255) as f64;
                        result | (((a + (b - a) * mix).round() as u32) << shift)
                    })
                });
                (*shape, color)
            }
        };
        ((shape as u32) << 24) | color
    }
}

pub fn schema(patch: bool) -> Value {
    use crate::schema::object;
    let shape = json!({"enum":["circle","square","diamond"]});
    let color = json!({"type":"string","pattern":"^#[0-9a-fA-F]{6}$"});
    let marker = object(json!({"color":color,"shape":shape}), &["color", "shape"]);
    let field = json!({"type":"string","minLength":1,"maxLength":8202});
    let single = object(
        json!({"mode":{"const":"single"},"symbol":marker}),
        &["mode", "symbol"],
    );
    let categories = object(
        json!({"mode":{"const":"categories"},"field":field,"classes":{"type":"object","maxProperties":12,"propertyNames":{"minLength":1,"maxLength":8192},"additionalProperties":marker},"other":marker}),
        &["mode", "field", "classes", "other"],
    );
    let ramp = object(
        json!({"mode":{"const":"ramp"},"field":field,"minimum":{"type":"number"},"maximum":{"type":"number"},"shape":shape,"colors":{"type":"array","minItems":3,"maxItems":3,"items":color}}),
        &["mode", "field", "minimum", "maximum", "shape", "colors"],
    );
    let mut styles = vec![single, categories, ramp];
    if patch {
        styles.push(json!({"type":"null"}));
    }
    json!({"type":"object","maxProperties":128,"propertyNames":{"maxLength":8192},
        "additionalProperties":{"oneOf":styles}})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn category_matching_distinguishes_other_and_missing() {
        let style: LayerStyle = serde_json::from_value(json!({
            "mode":"categories", "field":"attribute:habitat",
            "classes":{"Coastal":{"color":"#258461","shape":"diamond"}},
            "other":{"color":"#ffffff","shape":"square"}
        }))
        .unwrap();
        assert!(style.validate());
        assert_eq!(style.code(Some("Coastal"), None), 0x03258461);
        assert_eq!(style.code(Some("coastal"), None), 0x02ffffff);
        assert_eq!(style.code(Some(""), None), 0x02707986);
        assert_eq!(style.code(None, None), 0x02707986);
    }

    #[test]
    fn numeric_ramp_clamps_and_preserves_missing_at_extreme_domains() {
        let style = LayerStyle::Ramp {
            field: "value".into(),
            minimum: -f64::MAX,
            maximum: f64::MAX,
            colors: ["#000000".into(), "#112233".into(), "#ffffff".into()],
            shape: MarkerShape::Circle,
        };
        assert!(style.validate());
        assert_eq!(style.code(None, Some(0.0)), 0x01112233);
        assert_eq!(style.code(None, Some(f64::MAX)), 0x01ffffff);
        assert_eq!(style.code(None, Some(f64::NAN)), 0x01707986);
    }
}
