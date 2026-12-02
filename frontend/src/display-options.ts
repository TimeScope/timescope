import type { EngineContracts } from "./contracts";

export type DisplayOptions = Required<
  Omit<
    NonNullable<EngineContracts["view_set"]["args"]["display"]>,
    "show_centroids" | "show_shape_centroids"
  >
>;
export const defaultDisplay: DisplayOptions = {
  mode: "auto",
  density_shape: "square",
  density_maximum: null,
  cluster_pixels: 48,
  time_bin_minutes: 0,
  partition: "all",
  spatial_culling: true,
  show_points: true,
  show_shape_centers: true,
  point_scale: 1,
  track_opacity: 0.25,
  trail_opacity: 0.25,
  show_tracks: true,
  show_trails: true,
  trail_pixels: 2,
  trail_gap_minutes: 180,
  heat_radius: 32,
  heat_weight: "count",
  heat_max: null,
  heat_reference_zoom: null,
  bloom: false,
  bloom_strength: 1.3,
  bloom_radius: 0.1,
  bloom_threshold: 0.1,
};
export function fixedDensityMaximum(options: DisplayOptions): number | null {
  if (options.density_maximum === "auto") return null;
  return options.density_maximum?.fixed ?? options.heat_max;
}

type WireCell = NonNullable<EngineContracts["query"]["args"]["display_cell"]>;
export type DisplayCell = WireCell & Required<Pick<WireCell, "viewport">>;
export interface DisplayBin {
  cell: DisplayCell;
  count: number;
  selected_count: number;
  weight: number;
  first_time: number;
  last_time: number;
  sample_id: string;
  longitude: number;
  latitude: number;
  bounds: number[];
  event_bounds: number[];
  boundary?: [number, number][] | null;
}
export interface DisplayPacket {
  bins: DisplayBin[];
  count: number;
  aggregated: boolean;
  level: number;
  time_bin_minutes: number;
  cache_hit: boolean;
  revision: number;
  bounds: number[] | null;
  semantics: string;
}
