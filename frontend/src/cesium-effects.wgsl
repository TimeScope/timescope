// The display atlas is 512 x 512. Keep every intermediate on the scene's
// device. Only the finished RGBA raster and its legend values go to the CPU.
struct Settings {
  heat: vec4f,  // horizontal and vertical radii, fixed maximum, enabled
  bloom: vec4f, // radii, strength, threshold
  info: vec4f,  // fixed exposure, bloom enabled, bin count, unused
}
struct Atlas {
  peak: atomic<u32>,
  exposure: u32,
  rank: u32,
  prefixMask: u32,
  bins: array<atomic<u32>, 256>,
  pixels: array<u32>,
}
@group(0) @binding(0) var<uniform> settings: Settings;
@group(0) @binding(1) var<storage, read> points: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> raster: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read_write> scratch: array<f32>;
@group(0) @binding(4) var<storage, read_write> heat: array<f32>;
@group(0) @binding(5) var<storage, read_write> emission: array<f32>;
@group(0) @binding(6) var<storage, read_write> glow: array<f32>;
@group(0) @binding(7) var<storage, read_write> atlas: Atlas;

const side = 512u;
const area = side * side;

// Accumulate fractional weights without assuming an upper bound for an
// individual bin or quantizing low weights to a fixed-point grid.
fn accumulate(index: u32, weight: f32) {
  if (weight <= 0.0) { return; }
  var bits = atomicLoad(&raster[index]);
  loop {
    let updated = bitcast<u32>(bitcast<f32>(bits) + weight);
    let result = atomicCompareExchangeWeak(&raster[index], bits, updated);
    if (result.exchanged) { break; }
    bits = result.old_value;
  }
}

@compute @workgroup_size(64)
fn scatter(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= u32(settings.info.z)) { return; }
  let p = points[id.x];
  let base = vec2i(floor(p.xy));
  let f = fract(p.xy);
  for (var y = 0; y < 2; y++) {
    for (var x = 0; x < 2; x++) {
      let q = vec2u(base + vec2i(x, y));
      if (all(q < vec2u(side))) {
        let i = q.y * side + q.x;
        let k = select(1.0 - f.x, f.x, x == 1) * select(1.0 - f.y, f.y, y == 1);
        if (settings.heat.w > 0.0) { accumulate(i, p.z * k); }
        if (settings.info.y > 0.0) { accumulate(area + i, p.w * k); }
      }
    }
  }
}

fn exposure() -> f32 {
  if (settings.info.x > 0.0) { return settings.info.x; }
  return select(1.0, bitcast<f32>(atlas.exposure), atlas.exposure != 0u);
}

// One row/column per workgroup. Cache it once, even for very wide kernels.
// Adjacent dispatches use the same scratch allocation for the first axis.
var<workgroup> line: array<f32, 512>;
fn blur(lane: u32, row: u32, field: u32, vertical: bool) {
  let radii = select(settings.heat.xy, settings.bloom.xy, field != 0u);
  let r = max(1u, u32(select(radii.x, radii.y, vertical)) / select(1u, 4u, field == 1u));
  for (var x = lane; x < side; x += 256u) {
    let i = select(row * side + x, x * side + row, vertical);
    if (vertical) {
      line[x] = scratch[i];
    } else if (field == 2u) {
      line[x] = max(0.0, emission[i] / exposure() - settings.bloom.w);
    } else {
      line[x] = bitcast<f32>(atomicLoad(&raster[field * area + i]));
    }
  }
  workgroupBarrier();
  for (var x = lane; x < side; x += 256u) {
    var sum = 0.0;
    let stop = min(side, x + r + 1u);
    for (var j = max(x, r) - r; j < stop; j++) {
      let distance = max(j, x) - min(j, x);
      sum += line[j] * f32(r + 1u - distance);
    }
    let value = sum / f32(r + 1u);
    if (!vertical) {
      scratch[row * side + x] = value;
    } else {
      let i = x * side + row;
      if (field == 0u) {
        heat[i] = value;
        if (value > 0.0) { atomicMax(&atlas.peak, bitcast<u32>(value)); }
      } else if (field == 1u) {
        emission[i] = value;
      } else {
        glow[i] = value / ((radii.x + 1.0) * (radii.y + 1.0));
      }
    }
  }
}

@compute @workgroup_size(256)
fn heatX(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  blur(lane, group.x, 0u, false);
}

@compute @workgroup_size(256)
fn heatY(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  blur(lane, group.x, 0u, true);
}

@compute @workgroup_size(256)
fn emitX(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  blur(lane, group.x, 1u, false);
}

@compute @workgroup_size(256)
fn emitY(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  blur(lane, group.x, 1u, true);
}

@compute @workgroup_size(256)
fn glowX(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  blur(lane, group.x, 2u, false);
}

@compute @workgroup_size(256)
fn glowY(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  blur(lane, group.x, 2u, true);
}

// Select the exact positive 90th-percentile rank in four passes, one byte
// at a time. Positive f32s sort in the same order as their unsigned bits.
// Playback normally supplies a fixed exposure, skipping these dispatches.
@compute @workgroup_size(256)
fn histogram(@builtin(global_invocation_id) id: vec3u) {
  let bits = bitcast<u32>(emission[id.x]);
  if (bits != 0u && (bits & atlas.prefixMask) == atlas.exposure) {
    let shift = 24u - countOneBits(atlas.prefixMask);
    atomicAdd(&atlas.bins[(bits >> shift) & 255u], 1u);
  }
}

@compute @workgroup_size(1)
fn selectByte() {
  if (atlas.prefixMask == 0u) {
    var total = 0u;
    for (var i = 0u; i < 256u; i++) { total += atomicLoad(&atlas.bins[i]); }
    atlas.rank = (total * 9u) / 10u;
  }
  let shift = 24u - countOneBits(atlas.prefixMask);
  var found = false;
  for (var i = 0u; i < 256u; i++) {
    let count = atomicExchange(&atlas.bins[i], 0u);
    if (!found) {
      if (atlas.rank < count) {
        atlas.exposure |= i << shift;
        found = true;
      } else {
        atlas.rank -= count;
      }
    }
  }
  atlas.prefixMask |= 255u << shift;
}

// The TypeScript wrapper substitutes the shared palette from display-math.
const stops = array(/*HEAT_STOPS*/);
fn heatColor(value: f32) -> vec4f {
  if (value <= 0.0) { return vec4f(0.0); }
  let ceiling = select(bitcast<f32>(atomicLoad(&atlas.peak)), settings.heat.z, settings.heat.z > 0.0);
  let t = min(1.0, value / ceiling);
  let at = t * f32(/*LAST_STOP*/);
  let i = min(u32(at), /*LAST_STOP*/ - 1u);
  let rgb = floor(mix(stops[i], stops[i + 1u], at - f32(i)) + 0.5);
  return vec4f(rgb, floor(210.0 * min(1.0, t * 3.0) + 0.5)) / 255.0;
}

@compute @workgroup_size(256)
fn compose(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  var base = vec4f(0.0);
  var light = 0.0;
  if (settings.heat.w > 0.0) { base = heatColor(heat[i]); }
  if (settings.info.y > 0.0) {
    light = (0.12 * emission[i] / exposure() + glow[i] * settings.bloom.z) * 0.85;
  }
  let alpha = max(base.a, 1.0 - exp(-light * 1.3));
  if (alpha < 0.002) {
    atlas.pixels[i] = 0u;
    return;
  }
  let linearBase = pow(base.rgb, vec3f(2.2)) * base.a;
  let linearGlow = light * vec3f(1.0, 0.23, 0.1) + max(0.0, light - 1.0) * 0.7;
  let mapped = clamp((1.0 - exp(-(linearBase + linearGlow))) / alpha, vec3f(0.0), vec3f(1.0));
  atlas.pixels[i] = pack4x8unorm(vec4f(pow(mapped, vec3f(1.0 / 2.2)), alpha));
}
