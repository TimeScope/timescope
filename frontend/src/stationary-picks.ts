import type { Cartesian2, Scene } from "cesium";

type IdBuffer = {
  isCurrent(): boolean;
  pick(position: Cartesian2, width: number, height: number): ReturnType<Scene["pick"]>;
};
type CaptureScene = Scene & {
  capturePickIds?(position?: Cartesian2, width?: number, height?: number): Promise<IdBuffer>;
};
export type PressPick = {
  x: number;
  y: number;
  size: number;
  ids: Promise<IdBuffer | undefined>;
};

// A first click still uses a small asynchronous pick. A hovering pointer or
// repeated picks on one stationary view can share the exact GPU ID pass.
export class StationaryPicks {
  private buffer?: IdBuffer;
  private pending?: Promise<IdBuffer | undefined>;
  private readingFullView = false;
  private waiting = new Set<() => void>();
  private lastPick = -Infinity;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private scene: CaptureScene,
    private signal: AbortSignal,
    private moving: () => boolean,
    private centerHit?: (position: Cartesian2) => ReturnType<Scene["pick"]>,
  ) {
    const invalidate = () => {
      clearTimeout(this.timer);
      this.buffer = undefined;
      this.pending = undefined;
      this.lastPick = -Infinity;
      for (const cancel of this.waiting) cancel();
      this.waiting.clear();
    };
    const unsubscribe = scene.preRender.addEventListener(invalidate);
    scene.canvas.addEventListener("pointermove", event => {
      clearTimeout(this.timer);
      if (event.buttons || event.pointerType === "touch" || this.moving() || this.buffer?.isCurrent()) return;
      this.timer = setTimeout(() => void this.capture(), 150);
    }, { passive: true, signal });
    scene.canvas.addEventListener("pointerleave", () => clearTimeout(this.timer), { signal });
    signal.addEventListener("abort", () => {
      unsubscribe();
      invalidate();
    }, { once: true });
  }

  // A submitted GPU copy still has to finish. Release any clicks waiting on
  // its IDs as soon as the renderer replaces the frame they describe.
  private untilRender(read: Promise<IdBuffer>) {
    return new Promise<IdBuffer | undefined>(resolve => {
      const cancel = () => resolve(undefined);
      this.waiting.add(cancel);
      read.then(resolve, cancel).finally(() => this.waiting.delete(cancel));
    });
  }

  private capture() {
    if (this.pending) return this.pending;
    const scene = this.scene;
    // Cap retained RGBA at 8 MiB, and never add a full ID pass to animation.
    if (this.readingFullView || this.signal.aborted || this.moving() || !scene.capturePickIds ||
        !scene.requestRenderMode || scene.drawingBufferWidth * scene.drawingBufferHeight > 2_097_152)
      return;
    if (this.buffer?.isCurrent()) return this.buffer;
    const read = scene.capturePickIds();
    this.readingFullView = true;
    this.pending = this.untilRender(read.finally(() => {
      this.readingFullView = false;
      this.pending = undefined;
    })).then(buffer => {
      if (!this.signal.aborted && !this.moving() && buffer?.isCurrent())
        return this.buffer = buffer;
    });
    return this.pending;
  }

  // Start a small GPU read while the mouse button is held. A drag drops
  // this ticket. The ID still cannot commit before the actual click.
  press(position: Cartesian2, size: number): PressPick | undefined {
    const scene = this.scene;
    // The original parameterless extension only supports full-frame reads.
    if (this.signal.aborted || this.moving() || !scene.capturePickIds?.length ||
        this.buffer?.isCurrent() || this.pending || !scene.requestRenderMode) return;
    clearTimeout(this.timer);
    return {
      x: position.x, y: position.y, size,
      ids: this.untilRender(scene.capturePickIds(position, size, size)),
    };
  }

  async pick(position: Cartesian2, size: number, center: boolean, press?: PressPick) {
    if (this.signal.aborted) return {};
    const now = performance.now();
    const repeat = now - this.lastPick < 1000;
    this.lastPick = now;
    let buffer = this.buffer;
    if (!buffer?.isCurrent() && press?.size === size &&
        press.x === position.x && press.y === position.y) buffer = await press.ids;
    if (!buffer?.isCurrent() && !this.moving() && (repeat || this.pending)) buffer = await this.capture();
    if (this.signal.aborted) return {};
    // Hex density needs the exact center as well as the wider event hit.
    // Read both from one ID pass, including for fresh uncached probes.
    if (center && !buffer?.isCurrent() && this.scene.capturePickIds?.length)
      buffer = await this.untilRender(this.scene.capturePickIds(position, size, size));
    if (this.signal.aborted) return {};
    if (buffer?.isCurrent() && (!this.moving() || center)) return {
      hit: buffer.pick(position, size, size),
      exact: center ? buffer.pick(position, 1, 1) : undefined,
    };
    if (!center && !this.moving()) {
      const hit = this.centerHit?.(position);
      if (hit) return { hit };
    }
    const hit = await this.scene.pick(position, size, size);
    const exact = center && !this.signal.aborted ? await this.scene.pick(position, 1, 1) : undefined;
    return { hit, exact };
  }
}
