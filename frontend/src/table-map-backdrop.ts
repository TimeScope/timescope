import type { SpaceTimeView } from "./view";

const FRAME_INTERVAL_MS = 125;

export function streamTableMapBackdrop(
  view: SpaceTimeView,
  center: HTMLElement,
  send: (frame: string) => Promise<void>,
) {
  const frame = document.createElement("canvas");
  const context = frame.getContext("2d", { alpha: false });
  let active = true;
  let sending = false;
  let missedFrame = false;
  let lastImage = "";
  let nextCapture = 0;
  let trailingRender: ReturnType<typeof setTimeout> | undefined;
  const requestTrailingRender = () => {
    if (!active || trailingRender !== undefined) return;
    trailingRender = setTimeout(() => {
      trailingRender = undefined;
      view.requestRender();
    }, Math.max(0, nextCapture - performance.now()));
  };
  const publish = async () => {
    const blob = await new Promise<Blob | null>((resolve) =>
      frame.toBlob(resolve, "image/jpeg", 0.72),
    );
    if (!active || !blob) return;
    const image = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    if (active && image !== lastImage) {
      await send(image);
      lastImage = image;
    }
  };
  const capture = () => {
    if (!context) return;
    if (sending) {
      missedFrame = true;
      return;
    }
    const now = performance.now();
    if (now < nextCapture) {
      requestTrailingRender();
      return;
    }
    clearTimeout(trailingRender);
    trailingRender = undefined;

    // Sample the map behind the center pane, without UI or other windows.
    const source = view.renderer.domElement;
    const map = source.getBoundingClientRect();
    const pane = center.getBoundingClientRect();
    const left = Math.max(map.left, pane.left);
    const top = Math.max(map.top, pane.top);
    const width = Math.min(map.right, pane.right) - left;
    const height = Math.min(map.bottom, pane.bottom) - top;
    if (width < 1 || height < 1 || !source.width || !source.height) return;
    const scale = Math.min(1, 640 / width, 400 / height);
    const xRatio = source.width / map.width;
    const yRatio = source.height / map.height;
    const pixelsWide = Math.max(1, Math.round(width * scale));
    const pixelsHigh = Math.max(1, Math.round(height * scale));
    if (frame.width !== pixelsWide) frame.width = pixelsWide;
    if (frame.height !== pixelsHigh) frame.height = pixelsHigh;
    nextCapture = now + FRAME_INTERVAL_MS;
    try {
      // The renderer does not preserve its WebGL buffer. Copy it at postRender.
      context.drawImage(source, (left - map.left) * xRatio, (top - map.top) * yRatio,
        width * xRatio, height * yRatio, 0, 0, frame.width, frame.height);
    } catch {
      // The map can lose its graphics context during capture.
      return;
    }
    sending = true;
    void publish().catch(() => {
      // The receiving window may have closed while the frame was in transit.
    }).finally(() => {
      sending = false;
      if (missedFrame) requestTrailingRender();
      missedFrame = false;
    });
  };
  view.controls.addEventListener("frame", capture);
  view.requestRender();
  return () => {
    active = false;
    view.controls.removeEventListener("frame", capture);
    clearTimeout(trailingRender);
  };
}
