//! Bounded GeoTIFF metadata and viewport sampling for local files and COGs.
use crate::coordinates::{inverse_mercator, mercator};
use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder};
use std::{
    collections::BTreeMap,
    fs::File,
    io::{Read, Seek},
    path::Path,
};
use tiff::{
    decoder::{ChunkType, Decoder, DecodingResult, Limits},
    tags::Tag,
    ColorType,
};

pub(crate) struct RasterImage {
    pub bounds: [f64; 4],
    pub png: Vec<u8>,
}

struct Grid {
    bounds: [f64; 4],
    native: [f64; 4],
    mercator: bool,
    size: (u32, u32),
    nodata: Option<f64>,
}

pub(super) fn local(path: &Path) -> Result<RasterImage, String> {
    let file = crate::input_limits::CheckedReader(File::open(path).map_err(error)?);
    render(file, None, 1536, false)?
        .pop()
        .ok_or_else(|| "GeoTIFF has no WGS84 coverage".into())
}

pub(super) fn reproject_local(path: &Path) -> Result<RasterImage, String> {
    use std::{
        process::{Command, Stdio},
        time::{Duration, Instant},
    };

    let program = std::env::var_os("PATH")
        .into_iter()
        .flat_map(|path| std::env::split_paths(&path).collect::<Vec<_>>())
        .filter(|directory| directory.is_absolute())
        .map(|directory| {
            directory.join(if cfg!(windows) {
                "gdalwarp.exe"
            } else {
                "gdalwarp"
            })
        })
        .find(|candidate| candidate.is_file())
        .ok_or(
            "UNAVAILABLE: install GDAL (gdalwarp on the application PATH) to reproject a GeoTIFF",
        )?;

    // Give GDAL a single bounded local input, with no sidecars or datasets
    // from the source directory. The regular TimeScope decoder reads output.
    let work = tempfile::tempdir().map_err(error)?;
    let input = work.path().join("source.tif");
    let output = work.path().join("wgs84.tif");
    let original = crate::input_limits::CheckedReader(File::open(path).map_err(error)?);
    let size = std::io::copy(
        &mut original.take(super::MAX_ASSET + 1),
        &mut File::create(&input).map_err(error)?,
    )
    .map_err(error)?;
    if size > super::MAX_ASSET {
        return Err("RESOURCE_LIMIT: GeoTIFF exceeds the 256 MiB input limit".into());
    }
    let color =
        raster_color(&mut Decoder::new(File::open(&input).map_err(error)?).map_err(error)?)?;
    if !matches!(
        color,
        ColorType::Gray(8 | 16 | 32 | 64)
            | ColorType::GrayA(8 | 16)
            | ColorType::RGB(8 | 16)
            | ColorType::RGBA(8 | 16)
    ) {
        return Err("GeoTIFF reprojection requires supported grayscale, RGB or RGBA bands".into());
    }
    let mut command = Command::new(program);
    command
        .current_dir(work.path())
        .env("PROJ_NETWORK", "OFF")
        .env("GDAL_DISABLE_READDIR_ON_OPEN", "EMPTY_DIR")
        .env("GDAL_PAM_ENABLED", "NO")
        .env("GDAL_CACHEMAX", "64")
        .env("GDAL_NUM_THREADS", "1")
        .args([
            "-q",
            "-if",
            "GTiff",
            "-of",
            "GTiff",
            "-t_srs",
            "EPSG:4326",
            "-ts",
            "1536",
            "1536",
            "-wm",
            "64",
            "-co",
            "TILED=YES",
            "-nomd",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if matches!(color, ColorType::GrayA(_) | ColorType::RGBA(_)) {
        command.arg("-srcalpha");
    }
    if !matches!(color, ColorType::Gray(32 | 64)) {
        command.args(["-dstalpha", "-co", "ALPHA=NON-PREMULTIPLIED"]);
    }
    let mut child = command.arg(&input).arg(&output).spawn().map_err(error)?;
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        let pending = (|| {
            crate::operation::check()?;
            if Instant::now() > deadline {
                return Err("RESOURCE_LIMIT: GDAL reprojection exceeded 60 seconds".into());
            }
            child.try_wait().map_err(error)
        })();
        match pending {
            Ok(Some(status)) if status.success() => return local(&output),
            Ok(Some(_)) => return Err("GDAL could not reproject this GeoTIFF. Check that the file includes a supported source CRS.".into()),
            Ok(None) => std::thread::sleep(Duration::from_millis(30)),
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
        }
    }
}

fn error(e: impl std::fmt::Display) -> String {
    format!("GeoTIFF: {e}")
}

fn raster_color(reader: &mut Decoder<impl Read + Seek>) -> Result<ColorType, String> {
    let color = reader.colortype().map_err(error)?;
    // The TIFF decoder exposes gray plus alpha as multiband. Accept the extra
    // band only when the TIFF declares unassociated alpha explicitly.
    if let ColorType::Multiband {
        bit_depth: bit_depth @ (8 | 16),
        num_samples: 2,
    } = color
    {
        if reader
            .get_tag_unsigned::<u16>(Tag::PhotometricInterpretation)
            .map_err(error)?
            == 1
            && reader
                .find_tag(Tag::ExtraSamples)
                .map_err(error)?
                .map(|value| value.into_u16_vec().map_err(error))
                .transpose()?
                .as_deref()
                == Some(&[2])
        {
            return Ok(ColorType::GrayA(bit_depth));
        }
    }
    Ok(color)
}

impl Grid {
    fn from_tiff(reader: &mut Decoder<impl Read + Seek>) -> Result<Self, String> {
        let keys = reader
            .get_tag_u16_vec(Tag::GeoKeyDirectoryTag)
            .map_err(error)?;
        if keys.len() < 4 || keys[0] != 1 || keys.len() < 4 + 4 * usize::from(keys[3]) {
            return Err("Invalid GeoTIFF key directory".into());
        }
        let key = |id| {
            keys[4..4 + 4 * usize::from(keys[3])]
                .as_chunks::<4>()
                .0
                .iter()
                .find(|row| row[..3] == [id, 0, 1])
                .map(|row| row[3])
        };
        let mercator = match (key(1024), key(2048), key(3072)) {
            (Some(2) | None, Some(4326), None) => false,
            (Some(1) | None, _, Some(3857)) => true,
            _ => return Err("GeoTIFF requires EPSG:4326 or EPSG:3857 georeferencing".into()),
        };
        let orientation = reader
            .find_tag_unsigned::<u16>(Tag::Orientation)
            .map_err(error)?;
        if orientation.is_some_and(|n| n != 1) {
            return Err("GeoTIFF requires upper-left TIFF orientation".into());
        }
        let (mut left, mut top, dx, dy) = if let Some(matrix) = reader
            .find_tag(Tag::ModelTransformationTag)
            .map_err(error)?
        {
            let m = matrix.into_f64_vec().map_err(error)?;
            if m.len() != 16 || [1, 2, 4, 6, 12, 13, 14].iter().any(|&i| m[i] != 0.) || m[15] != 1.
            {
                return Err(
                    "Rotated or skewed GeoTIFF grids require reprojection before opening".into(),
                );
            }
            (m[3], m[7], m[0], -m[5])
        } else {
            let scale = reader
                .get_tag_f64_vec(Tag::ModelPixelScaleTag)
                .map_err(error)?;
            let tie = reader
                .get_tag_f64_vec(Tag::ModelTiepointTag)
                .map_err(error)?;
            if scale.len() != 3 || tie.len() != 6 {
                return Err("GeoTIFF requires an affine scale and tie point".into());
            }
            (
                tie[3] - tie[0] * scale[0],
                tie[4] + tie[1] * scale[1],
                scale[0],
                scale[1],
            )
        };
        if dx <= 0. || dy <= 0. || ![left, top, dx, dy].iter().all(|n| n.is_finite()) {
            return Err("GeoTIFF requires a north-up grid with positive pixel sizes".into());
        }
        match key(1025) {
            Some(2) => {
                left -= dx / 2.;
                top += dy / 2.;
            }
            None | Some(1) => {}
            _ => return Err("Unsupported GeoTIFF raster registration".into()),
        }
        let size = reader.dimensions().map_err(error)?;
        let [right, bottom] = [left + f64::from(size.0) * dx, top - f64::from(size.1) * dy];
        let native = [left, bottom, right, top];
        let (west, south, east, north) = if mercator {
            let (s, w) = inverse_mercator(left, bottom);
            let (n, e) = inverse_mercator(right, top);
            (
                w,
                s.max(-crate::wmts::MERCATOR_LIMIT),
                e,
                n.min(crate::wmts::MERCATOR_LIMIT),
            )
        } else {
            (left, bottom, right, top)
        };
        if west < -180.0000001 || east > 180.0000001 || south < -90.0000001 || north > 90.0000001 {
            return Err("GeoTIFF bounds exceed the supported world extent".into());
        }
        let bounds = crate::wmts::validate_bounds([
            west.max(-180.),
            south.max(-90.),
            east.min(180.),
            north.min(90.),
        ])?;
        let nodata = reader
            .find_tag(Tag::GdalNodata)
            .map_err(error)?
            .map(|v| v.into_string())
            .transpose()
            .map_err(error)?
            .and_then(|v| v.trim_end_matches('\0').trim().parse().ok());
        Ok(Self {
            bounds,
            native,
            mercator,
            size,
            nodata,
        })
    }

    fn window(&self, bounds: [f64; 4]) -> [f64; 4] {
        if !self.mercator {
            return bounds;
        }
        let sw = mercator(bounds[1], bounds[0]);
        let ne = mercator(bounds[3], bounds[2]);
        [sw[0], sw[1], ne[0], ne[1]]
    }
}

pub(crate) fn render(
    source: impl Read + Seek,
    bounds: Option<[f64; 4]>,
    pixels: u32,
    cog: bool,
) -> Result<Vec<RasterImage>, String> {
    let mut limits = Limits::default();
    limits.decoding_buffer_size = 32 * 1024 * 1024;
    limits.intermediate_buffer_size = 16 * 1024 * 1024;
    let mut reader = Decoder::new(source).map_err(error)?.with_limits(limits);
    let grid = Grid::from_tiff(&mut reader)?;
    if cog && reader.get_chunk_type() != ChunkType::Tile {
        return Err("A remote COG must use internal TIFF tiles".into());
    }
    let mut selections = Vec::new();
    let view = bounds.unwrap_or(grid.bounds);
    for (west, east) in crate::wmts::longitude_ranges(view[0], view[2]) {
        let b = [
            west.max(grid.bounds[0]),
            view[1].max(grid.bounds[1]),
            east.min(grid.bounds[2]),
            view[3].min(grid.bounds[3]),
        ];
        if b[0] < b[2] && b[1] < b[3] {
            selections.push(b);
        }
    }
    if selections.is_empty() {
        return Ok(vec![]);
    }
    let [left, bottom, right, top] = grid.native;
    let fraction = selections
        .iter()
        .map(|&b| {
            let w = grid.window(b);
            ((w[2] - w[0]) / (right - left)).max((w[3] - w[1]) / (top - bottom))
        })
        .fold(0., f64::max);
    let base_color = raster_color(&mut reader)?;
    let mut overview = 0;
    let mut overview_size = grid.size;
    // COG overviews are reduced-resolution IFDs. Other pages and mask IFDs
    // are not alternate resolutions of the base image.
    for index in 1..=24 {
        if !reader.more_images() {
            break;
        }
        reader.next_image().map_err(error)?;
        if reader
            .find_tag_unsigned::<u32>(Tag::NewSubfileType)
            .map_err(error)?
            != Some(1)
            || raster_color(&mut reader)? != base_color
        {
            continue;
        }
        let size = reader.dimensions().map_err(error)?;
        let (sx, sy) = (
            f64::from(size.0) / f64::from(grid.size.0),
            f64::from(size.1) / f64::from(grid.size.1),
        );
        if (sx - sy).abs() > 1. / f64::from(grid.size.0.min(grid.size.1)) {
            continue;
        }
        if size.0.max(size.1) < overview_size.0.max(overview_size.1)
            && f64::from(size.0.max(size.1)) * fraction >= f64::from(pixels) / 1.5
        {
            overview = index;
            overview_size = size;
        }
    }
    reader.seek_to_image(overview).map_err(error)?;
    selections
        .into_iter()
        .map(|bounds| {
            let png = sample(&mut reader, &grid, bounds, pixels)?;
            Ok(RasterImage { bounds, png })
        })
        .collect()
}

fn sample(
    reader: &mut Decoder<impl Read + Seek>,
    grid: &Grid,
    bounds: [f64; 4],
    pixels: u32,
) -> Result<Vec<u8>, String> {
    if reader
        .find_tag_unsigned::<u16>(Tag::PlanarConfiguration)
        .map_err(error)?
        .unwrap_or(1)
        != 1
    {
        return Err("GeoTIFF requires interleaved bands".into());
    }
    let color = raster_color(reader)?;
    let bands =
        match color {
            ColorType::Gray(8 | 16 | 32 | 64) => 1,
            ColorType::GrayA(8 | 16) => 2,
            ColorType::RGB(8 | 16) => 3,
            ColorType::RGBA(8 | 16) => 4,
            _ => return Err(
                "GeoTIFF requires byte-aligned grayscale, 8/16-bit RGB or 8/16-bit RGBA samples"
                    .into(),
            ),
        };
    let (src_w, src_h) = reader.dimensions().map_err(error)?;
    let (chunk_w, chunk_h) = reader.chunk_dimensions();
    if chunk_w == 0 || chunk_h == 0 {
        return Err("Invalid GeoTIFF chunk size".into());
    }
    let across = src_w.div_ceil(chunk_w);
    let [left, bottom, right, top] = grid.native;
    let [west, south, east, north] = bounds;
    let window = grid.window(bounds);
    let nominal_w = (window[2] - window[0]) / (right - left) * f64::from(src_w);
    let nominal_h = (window[3] - window[1]) / (top - bottom) * f64::from(src_h);
    let scale = (f64::from(pixels) / nominal_w.max(nominal_h)).min(1.);
    let width = (nominal_w * scale).round().max(1.) as u32;
    let height = (nominal_h * scale).round().max(1.) as u32;
    let mut chunks = BTreeMap::<u32, Vec<(usize, u32, u32)>>::new();
    for row in 0..height {
        let lat = north - (north - south) * (f64::from(row) + 0.5) / f64::from(height);
        let y = if grid.mercator {
            mercator(lat, 0.)[1]
        } else {
            lat
        };
        let j = (((top - y) / (top - bottom) * f64::from(src_h)) as u32).min(src_h - 1);
        for col in 0..width {
            let lon = west + (east - west) * (f64::from(col) + 0.5) / f64::from(width);
            let x = if grid.mercator {
                mercator(0., lon)[0]
            } else {
                lon
            };
            let i = (((x - left) / (right - left) * f64::from(src_w)) as u32).min(src_w - 1);
            let chunk = (j / chunk_h)
                .checked_mul(across)
                .and_then(|n| n.checked_add(i / chunk_w))
                .ok_or("GeoTIFF chunk index overflow")?;
            chunks.entry(chunk).or_default().push((
                (row * width + col) as usize,
                i % chunk_w,
                j % chunk_h,
            ));
        }
    }
    if chunks.len() > 4096 {
        return Err(
            "GeoTIFF viewport spans too many chunks; zoom in or add lower-resolution overviews"
                .into(),
        );
    }
    let mut rgba = vec![0u8; (width * height) as usize * 4];
    let mut gray = vec![f64::NAN; (width * height) as usize];
    let (mut low, mut high) = (f64::INFINITY, f64::NEG_INFINITY);
    let mut stretch = false;
    for (chunk, positions) in chunks {
        crate::operation::check()?;
        let data = reader.read_chunk(chunk).map_err(error)?;
        let (pitch, _) = reader.chunk_data_dimensions(chunk);
        let byte_samples = matches!(&data, DecodingResult::U8(_));
        stretch |= bands == 1 && !byte_samples;
        let max_color = if color.bit_depth() == 16 {
            65535.
        } else {
            255.
        };
        for (dest, x, y) in positions {
            let index = (y as usize * pitch as usize + x as usize) * bands;
            let Some(first) = value(&data, index) else {
                return Err("Unsupported GeoTIFF samples or incomplete chunk".into());
            };
            if !first.is_finite()
                || grid.nodata == Some(first)
                    && (1..bands.min(3)).all(|band| value(&data, index + band) == Some(first))
            {
                continue;
            }
            let quantize = |n: f64| (n * 255. / max_color).round().clamp(0., 255.) as u8;
            let sample = |band| {
                value(&data, index + band)
                    .map(quantize)
                    .ok_or("Incomplete GeoTIFF color data")
            };
            let pixel = match bands {
                1 if stretch => {
                    gray[dest] = first;
                    low = low.min(first);
                    high = high.max(first);
                    [0, 0, 0, 255]
                }
                1 => [first as u8, first as u8, first as u8, 255],
                2 => [
                    quantize(first),
                    quantize(first),
                    quantize(first),
                    sample(1)?,
                ],
                3 => [quantize(first), sample(1)?, sample(2)?, 255],
                _ => [quantize(first), sample(1)?, sample(2)?, sample(3)?],
            };
            rgba[dest * 4..dest * 4 + 4].copy_from_slice(&pixel);
        }
    }
    if stretch {
        for (pixel, n) in rgba.as_chunks_mut::<4>().0.iter_mut().zip(gray) {
            if n.is_finite() {
                let gray = if high == low {
                    127
                } else {
                    ((n - low) / (high - low) * 255.) as u8
                };
                pixel[..3].fill(gray);
            }
        }
    }
    let mut png = Vec::new();
    PngEncoder::new(&mut png)
        .write_image(&rgba, width, height, ExtendedColorType::Rgba8)
        .map_err(error)?;
    Ok(png)
}

fn value(data: &DecodingResult, index: usize) -> Option<f64> {
    macro_rules! get {
        ($v:expr) => {
            $v.get(index).map(|&v| v as f64)
        };
    }
    match data {
        DecodingResult::U8(v) => get!(v),
        DecodingResult::U16(v) => get!(v),
        DecodingResult::U32(v) => get!(v),
        DecodingResult::U64(v) => get!(v),
        DecodingResult::I8(v) => get!(v),
        DecodingResult::I16(v) => get!(v),
        DecodingResult::I32(v) => get!(v),
        DecodingResult::I64(v) => get!(v),
        DecodingResult::F32(v) => get!(v),
        DecodingResult::F64(v) => get!(v),
        DecodingResult::F16(v) => v.get(index).map(|&v| v.to_f64()),
    }
}
