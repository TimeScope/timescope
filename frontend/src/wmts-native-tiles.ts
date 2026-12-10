import {
  type Credit,
  Event as CesiumEvent,
  Math as CesiumMath,
  WebMercatorTilingScheme,
  type ImageryProvider,
} from "cesium";
import type { Raster } from "./types";

const grid = new WebMercatorTilingScheme();
export const nativeWmtsTileLimit = 128;

export function nativeWmtsLevel(tiles: Raster["tiles"]): number | undefined {
  const first = tiles[0]?.request;
  if (!first) return;
  const level = Math.round(
    Math.log2(360 / (first.bounds[2] - first.bounds[0])),
  );
  if (!Number.isInteger(level) || level < 0 || level > 24) return;
  const count = 2 ** level;
  if (
    tiles.every(({ request: tile }) => {
      if (
        tile.geographic ||
        tile.matrix !== first.matrix ||
        tile.bounds.length !== 4 ||
        !Number.isInteger(tile.col) ||
        !Number.isInteger(tile.row) ||
        tile.col < 0 ||
        tile.row < 0 ||
        tile.col >= count ||
        tile.row >= count
      )
        return false;
      const r = grid.tileXYToRectangle(tile.col, tile.row, level);
      return [r.west, r.south, r.east, r.north].every(
        (a, i) => Math.abs(CesiumMath.toDegrees(a) - tile.bounds[i]) < 1e-7,
      );
    })
  )
    return level;
}

/** Serve already-authorised WMTS tiles directly to Cesium without a viewport canvas. */
export class NativeWmtsTiles implements ImageryProvider {
  readonly tileWidth = 256;
  readonly tileHeight = 256;
  readonly minimumLevel = 0;
  readonly tilingScheme = grid;
  readonly rectangle = grid.rectangle;
  readonly hasAlphaChannel = true;
  readonly errorEvent = new CesiumEvent();
  readonly tileDiscardPolicy: ImageryProvider["tileDiscardPolicy"] = undefined!;
  readonly proxy: ImageryProvider["proxy"] = undefined!;
  requestedTiles = 0;
  private readonly byPosition = new Map<string, HTMLImageElement>();
  private readonly blank = document.createElement("canvas");

  constructor(
    readonly maximumLevel: number,
    readonly credit: Credit,
    private tiles: [number, number, HTMLImageElement][],
  ) {
    this.blank.width = this.blank.height = 256;
    for (const [x, y, image] of tiles) this.byPosition.set(`${x}/${y}`, image);
  }

  requestImage(x: number, y: number, level: number) {
    this.requestedTiles++;
    if (level === this.maximumLevel)
      return Promise.resolve(this.byPosition.get(`${x}/${y}`) ?? this.blank);
    if (level > this.maximumLevel) return Promise.resolve(this.blank);
    const scale = 2 ** (this.maximumLevel - level);
    const left = x * scale,
      top = y * scale;
    const size = 256 / scale;
    let canvas: HTMLCanvasElement | undefined;
    for (const [col, row, image] of this.tiles) {
      if (
        col >= left &&
        col < left + scale &&
        row >= top &&
        row < top + scale
      ) {
        if (!canvas) {
          canvas = document.createElement("canvas");
          canvas.width = canvas.height = 256;
        }
        canvas
          .getContext("2d")!
          .drawImage(
            image,
            (col - left) * size,
            (row - top) * size,
            size,
            size,
          );
      }
    }
    return Promise.resolve(canvas ?? this.blank);
  }
  getTileCredits() {
    return [this.credit];
  }
  pickFeatures() {
    return undefined;
  }
  dispose() {
    this.byPosition.clear();
    this.tiles = [];
  }
}
