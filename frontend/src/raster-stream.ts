import type { Raster } from "./types";
import { drawRaster, mercatorLimit, mercatorY } from "./geographic";
/** One viewport canvas, independent of the number of provider tiles. Tile data
 * URLs are released after compositing; the disk cache retains reusable data. */
export class RasterStream {
  readonly canvas = document.createElement("canvas");
  readonly result: Raster;
  hasContent = false;
  private readonly geographic: boolean;
  private context: CanvasRenderingContext2D;
  constructor(
    readonly bounds: number[],
    pixels: number,
    maxSize = 4096,
  ) {
    this.geographic = bounds[1] < -mercatorLimit || bounds[3] > mercatorLimit;
    const longitude = bounds[2] - bounds[0] + (bounds[2] < bounds[0] ? 360 : 0);
    const aspect = this.geographic
      ? longitude / (bounds[3] - bounds[1])
      : longitude * Math.PI / 180 / (mercatorY(bounds[3]) - mercatorY(bounds[1]));
    const size = Math.min(
      maxSize,
      Math.max(512, 2 ** Math.ceil(Math.log2(Math.max(1, pixels)))),
    );
    this.canvas.width =
      aspect >= 1 ? size : Math.max(1, Math.round(size * aspect));
    this.canvas.height =
      aspect >= 1 ? Math.max(1, Math.round(size / aspect)) : size;
    this.context = this.canvas.getContext("2d")!;
    this.result = {
      tiles: [
        {
          request: {
            bounds: [...bounds],
            row: 0,
            col: 0,
            matrix: "viewport",
            geographic: this.geographic,
          },
          data_url: "",
          image: this.canvas,
          cache_hit: false,
        },
      ],
      requests: 0,
      cache_hits: 0,
      attribution: "",
    };
  }
  /** Reproject a bounded prior viewport canvas into this viewport. */
  seed(previous: RasterStream) {
    if (!previous.hasContent) return;
    this.hasContent = drawRaster(
      this.context, previous.canvas, previous.bounds, this.bounds,
      previous.geographic, this.geographic,
    );
    if (this.hasContent) this.result.attribution = previous.result.attribution;
  }
  async append(page: Raster, current: () => boolean) {
    for (const tile of page.tiles) {
      if (!current()) return;
      const image = new Image();
      image.src = tile.data_url;
      await image.decode();
      if (!current()) {
        image.src = "";
        return;
      }
      const drawn = drawRaster(
        this.context, image, tile.request.bounds, this.bounds,
        !!tile.request.geographic, this.geographic, true,
      );
      this.hasContent ||= drawn;
      image.src = "";
      tile.data_url = "";
    }
    this.result.requests = page.requests;
    this.result.cache_hits = page.cache_hits;
    this.result.attribution = page.attribution;
    this.result.total_tiles = page.total_tiles;
    this.result.next_offset = page.next_offset;
  }
}
