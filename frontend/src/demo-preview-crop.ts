/** Measured crop bounds exclude the side mattes and navigation rail. Hash checks
 * tie them to the captures so native WebViews do not need canvas pixel access. */
const captureSize = { width: 480, height: 300 };
const streetsCreditBand = 12;
export const streetsPreviewCredit = "OpenFreeMap · © OpenMapTiles · © OpenStreetMap contributors";
export const bundledPreviewCrops: Record<
  string,
  { width: number; height: number; left: number; right: number; sha256: string; streets?: true }
> = {
  "animal-gps-time.jpg": {
    ...captureSize,
    left: 47,
    right: 394,
    streets: true,
    sha256: "9b3bd4d55d131533e5d25fe1200b200baf4d440d91bfedbbf74eedf4e3d2be26",
  },
  "earthquakes-globe.jpg": {
    ...captureSize,
    left: 60,
    right: 386,
    sha256: "4915d5700766f98f6cdf2ae1a9f53f3177eed96deb50c6dbac124ea75a375cbd",
  },
  "elephant-seals-map.jpg": {
    ...captureSize,
    left: 47,
    right: 394,
    sha256: "e9fab33ef2aee74d69a5ced9965c51cd711bc9f8ecbf71fdeca246a2d6cac085",
  },
  "flight-altitude-time.jpg": {
    ...captureSize,
    left: 45,
    right: 394,
    sha256: "764f64ae8ea1a07be79475df08d4c8a6be1cdd73e8f6ba7f74859e0c713b4d58",
  },
  "hurricanes-globe.jpg": {
    ...captureSize,
    left: 60,
    right: 386,
    sha256: "42abaa3db62856c6f2edc77a6209f79af248319f607478dcb0648c8e3006184f",
  },
  "local-wildlife-map.jpg": {
    ...captureSize,
    left: 47,
    right: 394,
    streets: true,
    sha256: "4cdf321c6c2b813166e7fd0fc66622b1da6821d9721cd398ab574463719d96e5",
  },
  "noaa-ais-map.jpg": {
    ...captureSize,
    left: 47,
    right: 394,
    streets: true,
    sha256: "b01bcc2722b181793b33874c526c47aa06c013d9edbe97868f960850fde06ae4",
  },
  "starlink-orbits-globe.jpg": {
    ...captureSize,
    left: 59,
    right: 394,
    sha256: "76cfc50f59fa864d11c00caed29496e8bd586c956e416bd32e4d38f6ebd06a39",
  },
  "stork-migration-map.jpg": {
    ...captureSize,
    left: 47,
    right: 394,
    sha256: "8d560295eb83cfdb1fa9e1c6170d54ecaa665d8eab9b57109b1e2cf83c489881",
  },
  "ancient-y-dna-time.jpg": {
    ...captureSize,
    left: 44,
    right: 394,
    sha256: "4514caf44c95d14243117dbc57f3776ce9b0d110a986f8d4ff62a232f5b30f47",
  },
};

/** Detect only uniform dark side mattes, preserving nonuniform scene content. */
export function previewSideCrop(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
) {
  const flatDark = (x: number) => {
    const sums = [0, 0, 0],
      squares = [0, 0, 0];
    for (let y = 0; y < height; y++) {
      const offset = (y * width + x) * 4;
      for (let channel = 0; channel < 3; channel++) {
        const value = pixels[offset + channel];
        sums[channel] += value;
        squares[channel] += value * value;
      }
    }
    return sums.every((sum, channel) => {
      const mean = sum / height;
      return mean < 80 && squares[channel] / height - mean * mean < 9;
    });
  };
  const limit = Math.floor(width * 0.24);
  let left = 0,
    right = width;
  while (left < limit && flatDark(left)) left++;
  while (right > width - limit && flatDark(right - 1)) right--;
  // A blank image is not evidence of a matte. Avoid trimming its whole surface.
  if (!limit || !height || left === limit || right === width - limit)
    return { left: 0, right: width };
  // Remove the narrow JPEG transition at the matte boundary as in the mockup.
  return {
    left: left ? left + 2 : 0,
    right: right < width ? right - 2 : width,
  };
}

/** Crop in layout rather than rewriting the credited, bundled source images. */
export function cropDemoPreview(image: HTMLImageElement) {
  const frame = image.closest<HTMLElement>(".demo-preview-image")!;
  const apply = () => {
    try {
      const width = image.naturalWidth,
        height = image.naturalHeight;
      if (!width || !height) return;
      const bundled =
        bundledPreviewCrops[
          (image.getAttribute("src") || "").split("/").at(-1)!
        ];
      let bounds: { left: number; right: number };
      let croppedHeight = height;
      if (bundled?.width === width && bundled.height === height) {
        bounds = bundled;
        // The picker prints the full credit below these crops.
        if (bundled.streets) croppedHeight -= streetsCreditBand;
      } else {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d", { willReadFrequently: true })!;
        context.drawImage(image, 0, 0);
        bounds = previewSideCrop(
          context.getImageData(0, 0, width, height).data,
          width,
          height,
        );
      }
      const { left, right } = bounds;
      const croppedWidth = right - left;
      image.style.width = `${(100 * width) / croppedWidth}%`;
      image.style.marginLeft = `${(-100 * left) / croppedWidth}%`;
      frame.style.aspectRatio = `${croppedWidth} / ${croppedHeight}`;
      frame.style.setProperty("--demo-preview-ratio", String(croppedWidth / croppedHeight));
    } catch {
      // Preserve the full preview if a future image cannot be read as pixels.
    } finally {
      frame.dataset.previewReady = "true";
    }
  };
  // Unknown same-origin previews can still discover their matte at load time.
  image.addEventListener("load", apply, { once: true });
  if (image.complete) apply();
}
