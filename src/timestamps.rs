//! UTC timestamps with explicit ambiguity handling and fractional Unix seconds.
//!
//! The wire, SQLite and browser representation is IEEE 754 binary64 seconds.
//! Resolution is magnitude dependent (~0.24 microsecond around 2026), not an
//! arbitrary minute or second bucket. Source attributes retain the original text.
use jiff::{
    civil::{Date, DateTime, Time},
    fmt::{rfc2822, strtime},
    tz::Offset,
    Timestamp,
};
use serde::{Deserialize, Serialize};
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum DateOrder {
    #[default]
    Auto,
    Dmy,
    Mdy,
}
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum TimeEncoding {
    #[default]
    Auto,
    UnixSeconds,
    UnixMilliseconds,
    UnixMicroseconds,
    UnixNanoseconds,
    ExcelSerial,
    Excel1904,
    TimeOfDay,
}
#[derive(Clone, Debug, Default)]
pub struct Options<'a> {
    pub custom: &'a str,
    pub offset_minutes: i32,
    pub order: DateOrder,
    pub encoding: TimeEncoding,
    pub default_date: &'a str,
}
// Keep the existing workspace limits (-262143 through +262142). A Gregorian
// cycle repeats both leap years and weekdays. For expanded years outside
// Jiff's range, carry the exact whole-cycle displacement alongside the date.
const CALENDAR: std::ops::Range<f64> = -8_334_601_228_800.0..8_210_266_876_800.0;
const CYCLE: i64 = 146_097 * 86_400;

/// Use the shortest round-trip decimal to avoid inventing fractional digits.
fn epoch_nanos(epoch: f64) -> Option<i128> {
    if !CALENDAR.contains(&epoch) {
        return None;
    }
    let whole = epoch as i128 * 1_000_000_000;
    if epoch.fract() == 0. {
        return Some(whole);
    }
    let text = epoch.abs().to_string();
    let fraction = text.split_once('.')?.1;
    let nanos = format!("{fraction:0<9}")[..9].parse::<i128>().ok()?;
    Some(if epoch < 0. {
        whole - nanos
    } else {
        whole + nanos
    })
}

/// UTC civil date/time and seconds to add back for expanded years.
pub fn datetime(epoch: f64) -> Option<(DateTime, i64)> {
    datetime_nanos(epoch_nanos(epoch)?)
}

fn datetime_nanos(nanos: i128) -> Option<(DateTime, i64)> {
    let seconds = i64::try_from(nanos.div_euclid(1_000_000_000)).ok()?;
    if !CALENDAR.contains(&(seconds as f64)) {
        return None;
    }
    let shift = if (-377_673_580_800..253_370_764_800).contains(&seconds) {
        0 // Years -9998..=9998, leaving room for calendar arithmetic.
    } else {
        seconds.div_euclid(CYCLE) * CYCLE
    };
    let ts = Timestamp::new(seconds - shift, nanos.rem_euclid(1_000_000_000) as i32).ok()?;
    Some((Offset::UTC.to_datetime(ts), shift))
}

fn epoch(t: DateTime, shift: i64, offset_seconds: i64) -> Result<f64, String> {
    let origin = jiff::civil::date(1970, 1, 1).at(0, 0, 0, 0);
    let nanos =
        t.duration_since(origin).as_nanos() + i128::from(shift - offset_seconds) * 1_000_000_000;
    if nanos % 1_000_000_000 == 0 {
        return valid((nanos / 1_000_000_000) as f64);
    }
    // Construct the signed decimal before conversion for one binary64 rounding.
    let sign = if nanos < 0 { "-" } else { "" };
    let n = nanos.abs();
    valid(
        format!("{sign}{}.{:09}", n / 1_000_000_000, n % 1_000_000_000)
            .parse()
            .map_err(|_| "Invalid epoch")?,
    )
}
fn valid(timestamp: f64) -> Result<f64, String> {
    if !CALENDAR.contains(&timestamp) {
        return Err("Timestamp is outside the supported calendar".into());
    }
    Ok(timestamp)
}
fn numeric(s: &str, encoding: TimeEncoding) -> Result<f64, String> {
    if matches!(
        encoding,
        TimeEncoding::ExcelSerial | TimeEncoding::Excel1904
    ) {
        let serial = s.parse::<f64>().map_err(|_| "Invalid Excel date serial")?;
        if !serial.is_finite() || !(-100000. ..=3000000.).contains(&serial) {
            return Err("Excel date serial is out of range".into());
        }
        let base = if encoding == TimeEncoding::Excel1904 {
            24107.
        } else if serial < 60. {
            25568.
        } else {
            25569.
        };
        if encoding == TimeEncoding::ExcelSerial && (60. ..61.).contains(&serial) {
            return Err("Excel's fictitious 1900-02-29 cannot represent a real date".into());
        }
        // Split the day first to avoid cancellation in large serials.
        return valid((serial.floor() - base) * 86400. + serial.rem_euclid(1.) * 86400.);
    }
    let (whole, fraction) = s.split_once('.').unwrap_or((s, ""));
    if s.contains('.') && (fraction.is_empty() || !fraction.bytes().all(|b| b.is_ascii_digit())) {
        return Err("Invalid fractional timestamp".into());
    }
    if whole.trim_start_matches(['-', '+']).is_empty() {
        return Err("Invalid numeric timestamp".into());
    }
    let value = whole
        .parse::<i128>()
        .map_err(|_| "Invalid numeric timestamp")?;
    let digits = whole.trim_start_matches(['-', '+']).len();
    let scale: i128 = match encoding {
        TimeEncoding::UnixMilliseconds => 1000,
        TimeEncoding::UnixMicroseconds => 1000000,
        TimeEncoding::UnixNanoseconds => 1000000000,
        TimeEncoding::Auto => match digits {
            13..=15 => 1000,
            16..=18 => 1000000,
            19.. => 1000000000,
            _ => 1,
        },
        _ => 1,
    };
    // Shift the decimal point as text, then perform one binary64 conversion.
    // This keeps equivalent seconds/ms/us/ns inputs identical and avoids first
    // rounding a 19-digit nanosecond integer through a float.
    let scale = scale as u128;
    let magnitude = value.unsigned_abs();
    let seconds = magnitude / scale;
    let places = scale.ilog10() as usize;
    let tail = if places == 0 {
        fraction.to_owned()
    } else {
        format!("{:0places$}{fraction}", magnitude % scale)
    };
    let sign = if s.starts_with('-') { "-" } else { "" };
    valid(
        format!("{sign}{seconds}.{tail}")
            .parse::<f64>()
            .map_err(|_| "Invalid fractional timestamp")?,
    )
}
fn normalize(s: &str) -> String {
    s.trim()
        .replace(['\u{00a0}', '\t'], " ")
        .replace(['年', '月'], "-")
        .replace('日', " ")
        .replace(" at ", " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}
/// Civil date and whole-cycle displacement in seconds.
pub fn date(s: &str, order: DateOrder) -> Result<(Date, i64), String> {
    let s = s.trim();
    if s.len() == 8 && s.bytes().all(|b| b.is_ascii_digit()) {
        if let Ok(d) = Date::strptime("%Y%m%d", s) {
            return Ok((d, 0));
        }
    }
    // JavaScript ISO strings use signed six-digit years outside 0000..9999.
    if s.starts_with(['-', '+']) {
        let invalid = || format!("Invalid calendar date: {s}");
        let (year, rest) = s[1..].split_once('-').ok_or_else(invalid)?;
        let year = s[..year.len() + 1]
            .parse::<i32>()
            .ok()
            .filter(|y| (-262143..=262142).contains(y))
            .ok_or_else(invalid)?;
        let (m, d) = rest.split_once('-').ok_or_else(invalid)?;
        let cycles = (year - 2000).div_euclid(400);
        let day = Date::new(
            (year - cycles * 400) as i16,
            m.parse().map_err(|_| invalid())?,
            d.parse().map_err(|_| invalid())?,
        )
        .map_err(|_| invalid())?;
        return Ok((day, i64::from(cycles) * CYCLE));
    }
    let parts: Vec<_> = s.split(['-', '/', '.', ' ']).collect();
    if parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
    {
        let a = parts[0].parse::<u32>().map_err(|_| "Invalid date")?;
        let b = parts[1].parse::<u32>().map_err(|_| "Invalid date")?;
        let c = parts[2].parse::<u32>().map_err(|_| "Invalid date")?;
        let (year, month, day) = if parts[0].len() == 4 {
            (a as i32, b, c)
        } else {
            if ![2, 4].contains(&parts[2].len()) {
                return Err("Date needs a two- or four-digit year".into());
            }
            let year = if parts[2].len() == 2 {
                if c >= 69 {
                    1900 + c as i32
                } else {
                    2000 + c as i32
                }
            } else {
                c as i32
            };
            let use_dmy = match order {
                DateOrder::Dmy => true,
                DateOrder::Mdy => false,
                DateOrder::Auto => {
                    if a > 12 && b <= 12 {
                        true
                    } else if b > 12 && a <= 12 || a == b {
                        false
                    } else {
                        return Err(format!(
                            "Ambiguous date {s}: choose Day/Month or Month/Day in import settings"
                        ));
                    }
                }
            };
            (
                year,
                if use_dmy { b } else { a },
                if use_dmy { a } else { b },
            )
        };
        return Date::new(
            year as i16,
            month.try_into().map_err(|_| "Invalid month")?,
            day.try_into().map_err(|_| "Invalid day")?,
        )
        .map(|d| (d, 0))
        .map_err(|_| format!("Invalid calendar date: {s}"));
    }
    let words = s
        .replace([',', '-', '/', '.'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    for format in [
        "%Y %b %d",
        "%Y %B %d",
        "%d %b %Y",
        "%d %B %Y",
        "%b %d %Y",
        "%B %d %Y",
        "%d %b %y",
        "%b %d %y",
        "%a %b %d %Y",
    ] {
        if let Ok(d) = Date::strptime(format, &words) {
            return Ok((d, 0));
        }
    }
    for format in ["%G-W%V-%u", "%Y-%j"] {
        if let Ok(d) = Date::strptime(format, s) {
            return Ok((d, 0));
        }
    }
    Err(format!("Unrecognized calendar date: {s}"))
}
fn clock(s: &str) -> Result<(u32, u32, u32, u32, bool), String> {
    let mut s = s
        .trim()
        .to_ascii_uppercase()
        .replace("A.M.", "AM")
        .replace("P.M.", "PM");
    let period = if s.ends_with("AM") {
        s.truncate(s.len() - 2);
        Some(false)
    } else if s.ends_with("PM") {
        s.truncate(s.len() - 2);
        Some(true)
    } else {
        None
    };
    // Compact HMM/HMMSS clocks can lose their leading zero in spreadsheet
    // numeric cells. Interpret them only here, where a clock is expected.
    let s = s.trim();
    let padded = if [3, 5].contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit()) {
        format!("0{s}")
    } else {
        s.to_owned()
    };
    let s = padded.as_str();
    let fields: Vec<String> = if s.contains(':') {
        s.split(':').map(str::to_owned).collect()
    } else if [4, 6].contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit()) {
        (0..s.len())
            .step_by(2)
            .map(|i| s[i..i + 2].to_owned())
            .collect()
    } else {
        vec![s.into()]
    };
    if fields.len() > 3 {
        return Err("Invalid time of day".into());
    }
    let mut hour = fields[0].parse::<u32>().map_err(|_| "Invalid hour")?;
    let minutes = fields
        .get(1)
        .map(|v| v.parse::<u32>())
        .transpose()
        .map_err(|_| "Invalid minute")?
        .unwrap_or(0);
    let (seconds, nanos) = if let Some(value) = fields.get(2) {
        let (n, f) = value
            .split_once(['.', ','])
            .map(|(a, b)| (a, Some(b)))
            .unwrap_or((value.as_str(), None));
        if f.is_some_and(|f| f.is_empty() || !f.bytes().all(|b| b.is_ascii_digit())) {
            return Err("Invalid seconds fraction".into());
        }
        let ns = f
            .map(|f| format!("{f:0<9}")[..9].parse::<u32>().unwrap())
            .unwrap_or(0);
        (n.parse::<u32>().map_err(|_| "Invalid seconds")?, ns)
    } else {
        (0, 0)
    };
    if let Some(pm) = period {
        if !(1..=12).contains(&hour) {
            return Err("12-hour time must use hours 1–12".into());
        }
        hour = hour % 12 + if pm { 12 } else { 0 };
    }
    if minutes >= 60
        || seconds >= 60
        || hour > 24
        || hour == 24 && (minutes != 0 || seconds != 0 || nanos != 0)
    {
        return Err("Invalid time of day".into());
    }
    Ok((hour % 24, minutes, seconds, nanos, hour == 24))
}
fn zone(s: &str, default: i32) -> Result<(String, i32), String> {
    let upper = s.to_ascii_uppercase();
    for suffix in [" UTC", " GMT", "Z"] {
        if upper.ends_with(suffix) {
            return Ok((s[..s.len() - suffix.len()].trim().into(), 0));
        }
    }
    if s.contains(':') || s.contains(['T', 't']) {
        for len in [6, 5, 3] {
            if s.len() > len {
                let index = s.len() - len;
                if !s.is_char_boundary(index) {
                    continue;
                }
                let tail = &s[index..];
                if tail.starts_with(['+', '-']) {
                    let digits = tail[1..].replace(':', "");
                    if [2, 4].contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit())
                    {
                        let hour = digits[..2].parse::<i32>().unwrap();
                        let minutes = if digits.len() == 4 {
                            digits[2..].parse::<i32>().unwrap()
                        } else {
                            0
                        };
                        if hour > 23 || minutes >= 60 {
                            return Err("Invalid UTC offset".into());
                        }
                        return Ok((
                            s[..index].trim().into(),
                            (hour * 60 + minutes) * if tail.starts_with('-') { -1 } else { 1 },
                        ));
                    }
                }
            }
        }
    }
    Ok((s.into(), default))
}
fn split(s: &str) -> (&str, &str) {
    if let Some(colon) = s.find(':') {
        let mut start = colon;
        while start > 0 && s.as_bytes()[start - 1].is_ascii_digit() {
            start -= 1;
        }
        return (
            s[..start].trim_end_matches([' ', 'T', 't', ',']),
            s[start..].trim(),
        );
    }
    if let Some((a, b)) = s.split_once(['T', 't']) {
        if b.bytes().all(|v| v.is_ascii_digit()) {
            return (a, b);
        }
    }
    if let Some((day, time)) = s.rsplit_once(' ') {
        if [4, 6].contains(&time.len())
            && time.bytes().all(|b| b.is_ascii_digit())
            && [DateOrder::Auto, DateOrder::Dmy, DateOrder::Mdy]
                .into_iter()
                .any(|o| date(day, o).is_ok())
        {
            return (day, time);
        }
    }
    let upper = s.to_ascii_uppercase();
    if upper.ends_with("AM")
        || upper.ends_with("PM")
        || upper.ends_with("A.M.")
        || upper.ends_with("P.M.")
    {
        let suffix = if upper.ends_with("M.") { 4 } else { 2 };
        let body = s[..s.len() - suffix].trim_end();
        if let Some(i) = body.rfind(' ') {
            return (body[..i].trim(), s[i + 1..].trim());
        }
        return ("", s);
    }
    (s, "")
}
pub(crate) fn rfc3339(input: &str) -> Option<(DateTime, &str)> {
    // Require a complete RFC 3339 epoch. Jiff also accepts partial times and
    // normalizes leap seconds to :59, which would silently change a sample.
    static EPOCH: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(concat!(
            r"^([0-9]{4}-[0-9]{2}-[0-9]{2}[Tt ][0-9]{2}:[0-9]{2}:[0-5][0-9]",
            r"(?:\.[0-9]+)?)([Zz]|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$"
        ))
        .unwrap()
    });
    let fields = EPOCH.captures(input)?;
    let local = &fields[1];
    let start = local[..local.len().min(29)] // nanoseconds, ignoring further digits
        .parse::<jiff::civil::DateTime>()
        .ok()?;
    let offset = match fields.get(2)?.as_str() {
        "Z" | "z" | "-00:00" => "+00:00",
        value => value,
    };
    Some((start, offset))
}

fn rfc3339_epoch(input: &str) -> Option<f64> {
    let (dt, offset) = rfc3339(input)?;
    let seconds = if offset == "+00:00" {
        0
    } else {
        i64::from(strtime::parse("%:z", offset).ok()?.offset()?.seconds())
    };
    epoch(dt, 0, seconds).ok()
}

// Preserve formats stored in existing import mappings. Jiff treats bare %f as
// a decimal fraction, whereas these mappings use it as an integer nano count.
fn custom_fields(format: &str, input: &str) -> Option<strtime::BrokenDownTime> {
    let mut value = std::borrow::Cow::Borrowed(input);
    let mut format = format
        .replace("%r", "%I:%M:%S %p")
        .replace("%T", "%H:%M:%S");
    // The permissive zone directive accepts Z and offsets with optional minutes.
    if format.ends_with("%#z") {
        format.truncate(format.len() - 3);
        format.push_str("%:::z");
        if input.ends_with(['Z', 'z']) {
            value = format!("{}+00:00", &input[..input.len() - 1]).into();
        } else if let Some(i) = input.rfind(['+', '-']) {
            if input.len() - i == 5 {
                format = format.replace("%:::z", "%z");
            }
        }
    }
    // Source strings may have more than nine digits. Keep the first nine
    // without rounding into the next second.
    if let Some((prefix, _)) = format.split_once("%.f") {
        let (_, pos) = strtime::BrokenDownTime::parse_prefix(prefix, value.as_ref()).ok()?;
        if let Some(fraction) = value.get(pos..)?.strip_prefix('.') {
            let count = fraction.bytes().take_while(u8::is_ascii_digit).count();
            if count > 9 {
                value.to_mut().replace_range(pos + 10..pos + 1 + count, "");
            }
        }
    }
    let input = value.as_ref();
    let mut fields = strtime::parse(&format, input)
        .or_else(|_| strtime::parse(format.replace("%z", "%:z"), input))
        .or_else(|_| strtime::parse(format.replace("%:z", "%z"), input))
        .ok()?;
    // Detect leap seconds before Jiff's normalization from 60 to 59 can
    // turn an unrepresentable instant into a valid but incorrect timestamp.
    if fields.second() == Some(59) && input.contains("60") {
        if let Some((prefix, _)) = format.split_once("%S") {
            let (_, pos) = strtime::BrokenDownTime::parse_prefix(prefix, input).ok()?;
            if input.get(pos..)?.trim_start().starts_with("60") {
                return None;
            }
        }
    }
    if let Some((prefix, _)) = format.split_once("%f") {
        let (_, pos) = strtime::BrokenDownTime::parse_prefix(prefix, input).ok()?;
        let digits = input
            .get(pos..)?
            .bytes()
            .take_while(u8::is_ascii_digit)
            .count()
            .min(9);
        let ns = input.get(pos..pos + digits)?.parse().ok()?;
        fields.set_subsec_nanosecond(Some(ns)).ok()?;
    }
    Some(fields)
}

pub fn parse(s: &str, options: &Options<'_>) -> Result<f64, String> {
    let s = normalize(s);
    if s.is_empty() {
        return Err("Timestamp is empty".into());
    }
    let assumed = i64::from(options.offset_minutes) * 60;
    if !options.custom.is_empty() {
        let mismatch = || {
            format!(
                "Timestamp does not match custom format {}: {s}",
                options.custom
            )
        };
        if options.custom == "%+" {
            // Saved %+ mappings also accept offsets written as +HHMM.
            if let Some(i) = s.rfind(['+', '-']) {
                if s.len() - i == 5 && s[i + 1..].bytes().all(|b| b.is_ascii_digit()) {
                    let mut normalized = s.clone();
                    normalized.insert(i + 3, ':');
                    return rfc3339_epoch(&normalized).ok_or_else(mismatch);
                }
            }
            return rfc3339_epoch(&s).ok_or_else(mismatch);
        }
        let fields = custom_fields(options.custom, &s).ok_or_else(mismatch)?;
        if let Some(ts) = fields.timestamp() {
            let dt = Offset::UTC
                .to_datetime(ts)
                .with()
                .subsec_nanosecond(fields.subsec_nanosecond().unwrap_or(0))
                .build()
                .map_err(|_| mismatch())?;
            return epoch(dt, 0, 0);
        }
        let (day, shift) = if fields.year().is_none()
            && fields.iso_week_year().is_none()
            && fields.hour().is_some()
        {
            date(options.default_date, DateOrder::Auto)?
        } else {
            (fields.to_date().map_err(|_| mismatch())?, 0)
        };
        let time = fields.to_time().map_err(|_| mismatch())?;
        let offset = fields.offset().map_or(assumed, |z| i64::from(z.seconds()));
        return epoch(day.to_datetime(time), shift, offset);
    }
    if options.encoding == TimeEncoding::TimeOfDay {
        if options.default_date.is_empty() {
            return Err("Time-only values require a default date or a separate date column".into());
        }
        return parse_fields(
            options.default_date,
            Some(&s),
            &Options {
                encoding: TimeEncoding::Auto,
                ..options.clone()
            },
        );
    }
    if options.encoding != TimeEncoding::Auto {
        let value = numeric(&s, options.encoding)?;
        return if matches!(
            options.encoding,
            TimeEncoding::ExcelSerial | TimeEncoding::Excel1904
        ) {
            valid(value - f64::from(options.offset_minutes) * 60.)
        } else {
            Ok(value)
        };
    }
    if let Some(t) = rfc3339_epoch(&s) {
        return Ok(t);
    }
    if s.contains(':') && s.contains(' ') && !s.contains(":60") {
        if let Ok(ts) = rfc2822::DateTimeParser::new().parse_timestamp(&s) {
            return epoch(Offset::UTC.to_datetime(ts), 0, 0);
        }
    }
    // Calendar-width integers must not silently switch units on a bad row.
    // Explicit Unix encodings are handled above, before automatic detection.
    if matches!(s.len(), 8 | 12 | 14) && s.bytes().all(|b| b.is_ascii_digit()) {
        let parsed = if s.len() == 8 {
            Date::strptime("%Y%m%d", &s).map(|d| d.to_datetime(Time::midnight()))
        } else if s.len() == 12 {
            DateTime::strptime("%Y%m%d%H%M", &s)
        } else {
            DateTime::strptime("%Y%m%d%H%M%S", &s)
        };
        let t = parsed.map_err(|_| format!(
            "Invalid compact calendar timestamp {s}. For Unix timestamps choose an explicit Unix encoding."
        ))?;
        if s.len() == 14 && s.ends_with("60") {
            return Err("Invalid seconds".into());
        }
        return epoch(t, 0, assumed);
    }
    if let Ok((d, shift)) = date(&s, options.order) {
        return epoch(d.to_datetime(Time::midnight()), shift, assumed);
    }
    if !options.default_date.is_empty()
        && [4, 6].contains(&s.len())
        && s.bytes().all(|v| v.is_ascii_digit())
    {
        return parse_fields(
            options.default_date,
            Some(&s),
            &Options {
                default_date: "",
                ..options.clone()
            },
        );
    }
    if s.trim_start_matches(['-', '+'])
        .bytes()
        .all(|b| b.is_ascii_digit() || b == b'.')
    {
        return numeric(&s, TimeEncoding::Auto);
    }
    let (value, offset) = zone(&s, options.offset_minutes)?;
    let (day, clock_text) = split(&value);
    let day = if day.is_empty() {
        options.default_date
    } else {
        day
    };
    let (d, shift) = date(day, options.order)?;
    if clock_text.is_empty() {
        return Err(format!("Unrecognized timestamp: {s}. Map a date column or provide a default date for time-only values."));
    }
    let (hour, minutes, seconds, nanos, next_day) = clock(clock_text)?;
    epoch(
        d.at(hour as i8, minutes as i8, seconds as i8, nanos as i32),
        shift + if next_day { 86_400 } else { 0 },
        i64::from(offset) * 60,
    )
}
/// Full ISO start/end intervals used by event standards such as Darwin Core.
/// Slash-separated calendar dates are left to the ordinary date parser.
pub fn parse_interval(s: &str, options: &Options<'_>) -> Result<Option<(f64, f64)>, String> {
    if !options.custom.is_empty() || options.encoding != TimeEncoding::Auto {
        return Ok(None);
    }
    let text = s.trim();
    // ISO year-month events describe the whole month, rather than a
    // measured event at an invented midnight on its first day. End is inclusive
    // using the last representable instant before the next month.
    let bytes = text.as_bytes();
    if bytes.len() == 7
        && bytes[4] == b'-'
        && bytes[..4].iter().all(u8::is_ascii_digit)
        && bytes[5..].iter().all(u8::is_ascii_digit)
    {
        let (first, _) = date(&format!("{text}-01"), options.order)?;
        let start = epoch(
            first.at(0, 0, 0, 0),
            0,
            i64::from(options.offset_minutes) * 60,
        )?;
        let end = previous(start + f64::from(first.days_in_month()) * 86_400.);
        return Ok(Some((start, end)));
    }
    let Some((start, end)) = text.split_once('/') else {
        return Ok(None);
    };
    let iso = |value: &str| {
        let b = value.trim().as_bytes();
        b.len() >= 10 && b.get(4) == Some(&b'-') && b[..4].iter().all(u8::is_ascii_digit)
    };
    if !iso(start) {
        return Ok(None);
    }
    if !iso(end) || end.contains('/') {
        return Err("Event intervals require full ISO start and end timestamps".into());
    }
    let start = parse(start, options)?;
    let end = parse(end, options)?;
    if end < start {
        return Err("Event interval ends before it starts".into());
    }
    Ok(Some((start, end)))
}
pub fn parse_fields(day: &str, time: Option<&str>, options: &Options<'_>) -> Result<f64, String> {
    let Some(time) = time.filter(|v| !v.trim().is_empty()) else {
        return parse(day, options);
    };
    let day = normalize(day);
    let time = normalize(time);
    if !options.custom.is_empty() {
        if let Ok(t) = parse(&format!("{day} {time}"), options) {
            return Ok(t);
        }
    }
    let day_text = split(&day).0;
    let (d, shift) = if !options.custom.is_empty() {
        (
            Date::strptime(options.custom, day_text)
                .map_err(|_| "Date column does not match custom format")?,
            0,
        )
    } else if !matches!(
        options.encoding,
        TimeEncoding::Auto | TimeEncoding::TimeOfDay
    ) {
        let (dt, shift) = datetime(numeric(&day, options.encoding)?).ok_or("Date overflow")?;
        (dt.date(), shift)
    } else {
        date(day_text, options.order)?
    };
    let time_text = split(&time);
    let value = if time_text.1.is_empty() {
        time.as_str()
    } else {
        time_text.1
    };
    let (value, offset) = zone(value, options.offset_minutes)?;
    let (hour, minutes, seconds, nanos, next_day) = if let Ok(n) = value.parse::<f64>() {
        if (0. ..1.).contains(&n) {
            let total = (n * 86_400_000_000_000.).round() as u64;
            let secs = (total / 1_000_000_000) as u32;
            (
                (secs / 3600) % 24,
                (secs / 60) % 60,
                secs % 60,
                (total % 1_000_000_000) as u32,
                secs == 86400,
            )
        } else {
            clock(&value)?
        }
    } else {
        clock(&value)?
    };
    epoch(
        d.at(hour as i8, minutes as i8, seconds as i8, nanos as i32),
        shift + if next_day { 86_400 } else { 0 },
        i64::from(offset) * 60,
    )
}
/// Evidence from numeric D/M dates. Never resolve conflicting or ambiguous samples silently.
pub fn infer_order<'a>(values: impl Iterator<Item = &'a str>) -> DateOrder {
    let mut dmy = false;
    let mut mdy = false;
    for s in values {
        let s = normalize(s);
        let first = split(&s).0;
        let p: Vec<_> = first.split(['/', '-', '.', ' ']).collect();
        if p.len() != 3 || p[0].len() == 4 {
            continue;
        }
        if let (Ok(a), Ok(b)) = (p[0].parse::<u32>(), p[1].parse::<u32>()) {
            dmy |= a > 12 && a <= 31 && b <= 12;
            mdy |= b > 12 && b <= 31 && a <= 12;
        }
    }
    match (dmy, mdy) {
        (true, false) => DateOrder::Dmy,
        (false, true) => DateOrder::Mdy,
        _ => DateOrder::Auto,
    }
}
fn year(d: DateTime, shift: i64) -> i32 {
    i32::from(d.year()) + (shift / CYCLE) as i32 * 400
}

// Retain the existing 3/6/9 fractional digits in labels and exports.
pub(crate) fn format_datetime(d: DateTime, time_only: bool) -> String {
    let ns = d.subsec_nanosecond();
    let precision = if ns == 0 {
        0
    } else if ns % 1_000_000 == 0 {
        3
    } else if ns % 1000 == 0 {
        6
    } else {
        9
    };
    let time = format!("{:.*}", precision, d.time());
    if time_only {
        time
    } else {
        format!("{} {time}", d.date())
    }
}

pub(crate) fn label(epoch: f64, separator: char) -> Option<String> {
    label_nanos(epoch_nanos(epoch)?, separator)
}

pub(crate) fn label_nanos(nanos: i128, separator: char) -> Option<String> {
    let (d, shift) = datetime_nanos(nanos)?;
    let y = year(d, shift);
    let y = if (0..=9999).contains(&y) {
        format!("{y:04}")
    } else {
        format!("{y:+05}")
    };
    Some(format!(
        "{y}-{:02}-{:02}{separator}{}",
        d.month(),
        d.day(),
        format_datetime(d, true)
    ))
}

/// Canonical UTC projections; these never change source timestamps or attributes.
pub fn utc_time(epoch: f64) -> Option<String> {
    label(epoch, 'T').map(|s| format!("{s}Z"))
}
pub fn utc_year(epoch: f64) -> Option<i32> {
    datetime(epoch).map(|(d, shift)| year(d, shift))
}

/// Immediately preceding representable timestamp, for inclusive calendar interval ends.
fn previous(t: f64) -> f64 {
    if t == 0. {
        -1e-9
    } else {
        f64::from_bits(if t > 0. {
            t.to_bits() - 1
        } else {
            t.to_bits() + 1
        })
    }
}

/// Duration between canonical decimal instants, without subtracting two large
/// floating epochs first. In particular, consecutive imported microseconds must
/// yield one microsecond, not binary epoch-cancellation noise in a speed result.
/// This does not recover source detail lost to binary64 representation.
pub fn seconds_between(end: f64, start: f64) -> f64 {
    if end.fract() == 0. && start.fract() == 0. {
        return end - start;
    }
    if let Some((a, b)) = epoch_nanos(end).zip(epoch_nanos(start)) {
        let nanos = a - b;
        if nanos != 0 || end == start {
            return nanos as f64 / 1_000_000_000.;
        }
    }
    end - start
}
