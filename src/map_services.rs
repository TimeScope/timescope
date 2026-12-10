//! WMS and range-backed COG raster sources, plus bounded OGC API feature reads.
use crate::wmts::{
    self, MapConfig, MapProtocol, RasterResult, RasterTile, TileRequest, TileService,
};
use base64::Engine as _;
use reqwest::{header, Url};
use serde_json::{json, Value};
use std::{
    collections::{BTreeSet, VecDeque},
    io::{Read, Seek, SeekFrom},
    sync::atomic::Ordering,
    time::Duration,
};

fn wms_options(config: &MapConfig) -> Result<(&'static str, &'static str, &'static str), String> {
    let version = match config.protocol {
        MapProtocol::Wms130 => "1.3.0",
        MapProtocol::Wms111 => "1.1.1",
        _ => return Err("Expected a WMS configuration".into()),
    };
    let crs = match config.matrix_set.to_ascii_uppercase().as_str() {
        "EPSG:4326" => "EPSG:4326",
        "CRS:84" if config.protocol == MapProtocol::Wms130 => "CRS:84",
        "EPSG:3857" => "EPSG:3857",
        _ => return Err("WMS requires EPSG:4326, EPSG:3857 or WMS 1.3.0 CRS:84".into()),
    };
    let format = match config.format.as_str() {
        "" | "image/png" => "image/png",
        "image/jpeg" => "image/jpeg",
        _ => return Err("WMS supports PNG and JPEG imagery".into()),
    };
    Ok((version, crs, format))
}

pub(crate) fn validate_map(config: &MapConfig) -> Result<(), String> {
    if !config.fields_within_budget() {
        return Err("RESOURCE_LIMIT: map layer field exceeds 16 KiB".into());
    }
    match config.protocol {
        MapProtocol::Wmts => {
            wmts::capability_url(&config.url)?;
            if config.enabled && (config.layer.is_empty() || config.matrix_set.is_empty()) {
                return Err("Enabled WMTS layers need a layer and matrix set".into());
            }
        }
        _ => {
            wmts::service_url(&config.url)?;
            if config.protocol != MapProtocol::Cog {
                wms_options(config)?;
                if config.layer.trim().is_empty() {
                    return Err("Enter the WMS layer identifier".into());
                }
            } else if config.follow_time {
                return Err("A COG URL does not have a timeline dimension".into());
            }
        }
    }
    Ok(())
}

fn wms_requests(
    config: &MapConfig,
    bounds: [f64; 4],
    pixels: u32,
) -> Result<Vec<TileRequest>, String> {
    let (version, crs, format) = wms_options(config)?;
    let projection = crs == "EPSG:3857";
    let [west, mut south, east, mut north] = bounds;
    if projection {
        south = south.max(-wmts::MERCATOR_LIMIT);
        north = north.min(wmts::MERCATOR_LIMIT);
    }
    if south >= north {
        return Ok(vec![]);
    }
    let date = &config.time;
    let base = wmts::service_url(&config.url)?;
    let preserved = base
        .query_pairs()
        .filter(|(key, _)| {
            ![
                "SERVICE",
                "REQUEST",
                "VERSION",
                "LAYERS",
                "STYLES",
                "FORMAT",
                "CRS",
                "SRS",
                "BBOX",
                "WIDTH",
                "HEIGHT",
                "TRANSPARENT",
                "TIME",
                "EXCEPTIONS",
            ]
            .iter()
            .any(|k| key.eq_ignore_ascii_case(k))
        })
        .collect::<Vec<_>>();
    let mut requests = Vec::new();
    for (col, (west, east)) in wmts::longitude_ranges(west, east).into_iter().enumerate() {
        let (xy, bbox) = if projection {
            let sw = crate::coordinates::mercator(south, west);
            let ne = crate::coordinates::mercator(north, east);
            let xy = [sw[0], sw[1], ne[0], ne[1]];
            (xy, xy)
        } else {
            let xy = [west, south, east, north];
            let bbox = if crs == "EPSG:4326" && version == "1.3.0" {
                [south, west, north, east]
            } else {
                xy
            };
            (xy, bbox)
        };
        let aspect = (xy[2] - xy[0]) / (xy[3] - xy[1]);
        let (width, height) = if aspect >= 1. {
            (pixels, (f64::from(pixels) / aspect).round().max(1.) as u32)
        } else {
            ((f64::from(pixels) * aspect).round().max(1.) as u32, pixels)
        };
        let mut url = base.clone();
        url.set_query(None);
        {
            let mut params = url.query_pairs_mut();
            params.extend_pairs(preserved.iter().map(|(k, v)| (k.as_ref(), v.as_ref())));
            params.extend_pairs([
                ("SERVICE", "WMS"),
                ("REQUEST", "GetMap"),
                ("VERSION", version),
                ("LAYERS", &config.layer),
                ("STYLES", &config.style),
                ("FORMAT", format),
                (if version == "1.3.0" { "CRS" } else { "SRS" }, crs),
                ("BBOX", &bbox.map(|v| v.to_string()).join(",")),
                ("WIDTH", &width.to_string()),
                ("HEIGHT", &height.to_string()),
                ("TRANSPARENT", "TRUE"),
            ]);
            if !date.is_empty() {
                params.append_pair("TIME", date);
            }
        }
        requests.push(TileRequest {
            url: url.into(),
            matrix: "wms".into(),
            row: 0,
            col: col as u32,
            bounds: [west, south, east, north],
            geographic: !projection,
        });
    }
    Ok(requests)
}

pub(crate) fn rasters(
    maps: &TileService,
    config: &MapConfig,
    bounds: [f64; 4],
    pixels: u32,
) -> Result<RasterResult, String> {
    validate_map(config)?;
    let bounds = wmts::validate_bounds(bounds)?;
    let pixels = pixels.clamp(1, 768);
    let (tiles, attribution): (Vec<RasterTile>, String) = match config.protocol {
        MapProtocol::Wms130 | MapProtocol::Wms111 => {
            let days = maps.access_settings()?.tile_ttl_days;
            let ttl = if config.time.is_empty() || config.time.eq_ignore_ascii_case("current") {
                Duration::from_secs(60)
            } else {
                Duration::from_secs(days * 86400)
            };
            let tiles = wms_requests(config, bounds, pixels)?
                .into_iter()
                .map(|request| maps.load_tile_with_ttl(request, ttl, false))
                .collect::<Result<_, _>>()?;
            (tiles, config.layer.clone())
        }
        MapProtocol::Cog => {
            let url = wmts::service_url(&config.url)?;
            let attribution = url.host_str().unwrap_or_default().to_owned();
            let reader = RangeReader::new(maps, url);
            let rasters = crate::gis::raster::render(reader, Some(bounds), pixels, true)?;
            let tiles = rasters
                .into_iter()
                .enumerate()
                .map(|(col, raster)| RasterTile {
                    request: TileRequest {
                        url: config.url.clone(),
                        matrix: "cog".into(),
                        row: 0,
                        col: col as u32,
                        bounds: raster.bounds,
                        geographic: true,
                    },
                    data_url: format!(
                        "data:image/png;base64,{}",
                        base64::engine::general_purpose::STANDARD.encode(raster.png)
                    ),
                    cache_hit: false,
                })
                .collect();
            (tiles, attribution)
        }
        MapProtocol::Wmts => return Err("Use wmts_rasters for a WMTS layer".into()),
    };
    Ok(RasterResult {
        total_tiles: tiles.len() as u64,
        tiles,
        next_offset: None,
        attribution,
        requests: maps.requests.load(Ordering::Relaxed),
        cache_hits: maps.hits.load(Ordering::Relaxed),
    })
}

struct RangeReader<'a> {
    maps: &'a TileService,
    url: Url,
    length: Option<u64>,
    pos: u64,
    transferred: u64,
    requests: usize,
    validator: Option<(header::HeaderName, header::HeaderValue)>,
    blocks: VecDeque<(u64, Vec<u8>)>,
}
impl<'a> RangeReader<'a> {
    const BLOCK: u64 = 512 * 1024;
    fn new(maps: &'a TileService, url: Url) -> Self {
        Self {
            maps,
            url,
            length: None,
            pos: 0,
            transferred: 0,
            requests: 0,
            validator: None,
            blocks: VecDeque::new(),
        }
    }
    fn fetch(&mut self, start: u64) -> std::io::Result<()> {
        if self.requests >= 192 || self.transferred + Self::BLOCK > 48 * 1024 * 1024 {
            return Err(std::io::Error::other(
                "COG transfer budget exceeded; zoom in or add lower-resolution overviews",
            ));
        }
        let maximum = start
            .checked_add(Self::BLOCK - 1)
            .ok_or_else(|| std::io::Error::other("COG offset overflow"))?;
        let mut headers = header::HeaderMap::new();
        headers.insert(
            header::RANGE,
            format!("bytes={start}-{maximum}").parse().unwrap(),
        );
        headers.insert(
            header::ACCEPT_ENCODING,
            header::HeaderValue::from_static("identity"),
        );
        if let Some((name, value)) = &self.validator {
            headers.insert(name.clone(), value.clone());
        }
        let response = self
            .maps
            .service_get(&self.url, Self::BLOCK, headers)
            .map_err(std::io::Error::other)?;
        let invalid = || std::io::Error::other("Invalid or changed COG Content-Range");
        let (range, total) = response
            .headers
            .get(header::CONTENT_RANGE)
            .and_then(|header| header.to_str().ok())
            .and_then(|value| value.strip_prefix("bytes "))
            .and_then(|value| value.split_once('/'))
            .ok_or_else(invalid)?;
        let (low, high) = range.split_once('-').ok_or_else(invalid)?;
        let total: u64 = total.parse().map_err(|_| invalid())?;
        if total == 0
            || start >= total
            || self.length.is_some_and(|len| len != total)
            || low.parse::<u64>() != Ok(start)
            || high.parse::<u64>() != Ok(maximum.min(total - 1))
            || response.bytes.len() as u64 != maximum.min(total - 1) - start + 1
        {
            return Err(invalid());
        }
        if self.length.is_none() {
            self.length = Some(total);
            self.validator = response
                .headers
                .get(header::ETAG)
                .filter(|tag| tag.as_bytes().starts_with(b"\""))
                .map(|etag| (header::IF_MATCH, etag.clone()))
                .or_else(|| {
                    response
                        .headers
                        .get(header::LAST_MODIFIED)
                        .map(|date| (header::IF_UNMODIFIED_SINCE, date.clone()))
                });
        } else if let Some((name, expected)) = &self.validator {
            let echoed = if name == header::IF_MATCH {
                header::ETAG
            } else {
                header::LAST_MODIFIED
            };
            if response
                .headers
                .get(echoed)
                .is_some_and(|actual| actual != expected)
            {
                return Err(std::io::Error::other("COG changed during the read"));
            }
        }
        self.transferred += response.bytes.len() as u64;
        self.requests += 1;
        self.blocks.push_front((start, response.bytes));
        self.blocks.truncate(16);
        Ok(())
    }
}
impl Read for RangeReader<'_> {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        crate::operation::check().map_err(std::io::Error::other)?;
        if out.is_empty() || self.length.is_some_and(|len| self.pos >= len) {
            return Ok(0);
        }
        let start = self.pos / Self::BLOCK * Self::BLOCK;
        let offset = (self.pos - start) as usize;
        if let Some(index) = self.blocks.iter().position(|(begin, _)| *begin == start) {
            let block = self.blocks.remove(index).unwrap();
            self.blocks.push_front(block);
        } else {
            self.fetch(start)?;
        }
        let block = &self.blocks.front().unwrap().1;
        let count = out.len().min(block.len() - offset);
        out[..count].copy_from_slice(&block[offset..offset + count]);
        self.pos += count as u64;
        Ok(count)
    }
}
impl Seek for RangeReader<'_> {
    fn seek(&mut self, seek: SeekFrom) -> std::io::Result<u64> {
        let target = match seek {
            SeekFrom::Start(n) => Some(n),
            SeekFrom::Current(n) => self.pos.checked_add_signed(n),
            SeekFrom::End(n) => {
                if self.length.is_none() {
                    self.fetch(0)?;
                }
                self.length.unwrap().checked_add_signed(n)
            }
        };
        self.pos = target.ok_or_else(|| std::io::Error::other("Invalid COG seek"))?;
        Ok(self.pos)
    }
}

pub(crate) fn ogc_features(
    maps: &TileService,
    endpoint: &str,
    bounds: Option<[f64; 4]>,
    datetime: Option<&str>,
) -> Result<Value, String> {
    let root = wmts::service_url(endpoint)?;
    let mut url = root.clone();
    let preserved = root
        .query_pairs()
        .filter(|(k, _)| !["bbox", "datetime", "limit"].contains(&k.as_ref()))
        .collect::<Vec<_>>();
    url.set_query(None);
    url.query_pairs_mut()
        .extend_pairs(preserved)
        .append_pair("limit", "1000");
    if let Some(b) = bounds {
        wmts::validate_bounds(b)?;
        url.query_pairs_mut()
            .append_pair("bbox", &b.map(|v| v.to_string()).join(","));
    }
    if let Some(datetime) = datetime.filter(|s| !s.is_empty()) {
        if datetime.len() > 128 || datetime.chars().any(char::is_control) {
            return Err("Invalid OGC API Features datetime filter".into());
        }
        url.query_pairs_mut().append_pair("datetime", datetime);
    }
    let mut headers = header::HeaderMap::new();
    headers.insert(
        header::ACCEPT,
        header::HeaderValue::from_static("application/geo+json, application/json;q=0.9"),
    );
    let mut seen = BTreeSet::new();
    let mut features = Vec::new();
    let mut bytes = 0;
    loop {
        if !seen.insert(url.clone()) || seen.len() > 64 {
            return Err(
                "OGC API Features paging loop or page limit exceeded; narrow the query".into(),
            );
        }
        let response = maps.service_get(&url, 8 * 1024 * 1024, headers.clone())?;
        bytes += response.bytes.len();
        if bytes > 32 * 1024 * 1024 {
            return Err("OGC API Features response exceeds 32 MiB; narrow the query".into());
        }
        let mut page: Value = serde_json::from_slice(&response.bytes)
            .map_err(|e| format!("Invalid GeoJSON response: {e}"))?;
        if page["type"] != "FeatureCollection" || !page["crs"].is_null() {
            return Err(
                "Expected a WGS84 GeoJSON FeatureCollection from an OGC collection items URL"
                    .into(),
            );
        }
        let rows = page["features"]
            .as_array_mut()
            .ok_or("Missing OGC API features")?;
        if features.len() + rows.len() > 50_000 {
            return Err(
                "OGC API Features exceeds 50,000 reference features; narrow the query".into(),
            );
        }
        features.append(rows);
        let next = page["links"].as_array().and_then(|links| {
            links.iter().find(|link| {
                link["rel"] == "next" && link["type"].as_str().is_none_or(|t| t.contains("json"))
            })
        });
        let Some(next) = next else { break };
        let href = next["href"].as_str().ok_or("Invalid OGC API next link")?;
        let next = url.join(href).map_err(|_| "Invalid OGC API next URL")?;
        if next.origin() != root.origin() || next.path() != root.path() {
            return Err(
                "OGC API Features next links must remain on the same collection endpoint".into(),
            );
        }
        url = next;
    }
    Ok(json!({"type":"FeatureCollection","features":features}))
}
