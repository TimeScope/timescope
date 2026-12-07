import "./style.css";
import "./liquid-glass.css";
import { call, native } from "./bridge";
import {
  attributeTableMarkup,
  createAttributeTables,
} from "./attribute-tables";
import { tableChannel } from "./table-windows";
import { setDateTimeDisplay, type Snapshot } from "./types";
if (!native) window.opener = null;
const host = document.querySelector<HTMLElement>("#table-panel")!;
const backdrop = document.querySelector<HTMLImageElement>(".table-map-backdrop")!;
const opaqueGlass = matchMedia("(prefers-reduced-transparency: reduce), (prefers-contrast: more), (forced-colors: active)");
host.innerHTML = attributeTableMarkup;
const error = (value: unknown) => {
  const el = document.querySelector<HTMLElement>("#table-window-error")!;
  el.textContent = String(value);
  el.hidden = false;
};
let snapshot: Snapshot;
let polling = false;
let initialized = false;
let lastRevision = -1;
let pending = Promise.resolve();
let channel: Awaited<ReturnType<typeof tableChannel>>;
let announced = false;
let mapBackdrop = false;
function syncMapBackdrop() {
  const enabled = document.documentElement.hasAttribute("data-liquid-glass") &&
    !opaqueGlass.matches && document.visibilityState !== "hidden";
  if (enabled === mapBackdrop) return;
  mapBackdrop = enabled;
  if (!enabled) {
    backdrop.hidden = true;
    backdrop.removeAttribute("src");
  }
  if (announced) void channel.send({ kind: "map-backdrop", enabled });
}
backdrop.onload = () => { backdrop.hidden = !mapBackdrop; };
backdrop.onerror = () => { backdrop.hidden = true; };
async function readSnapshot() {
  snapshot = (await call("snapshot", {
    compact: false,
    include_statistics: false,
  })) as Snapshot;
  setDateTimeDisplay(snapshot.preferences);
  const theme = snapshot.preferences.theme;
  document.documentElement.toggleAttribute("data-liquid-glass", snapshot.preferences.liquid_glass === true);
  document.documentElement.dataset.theme =
    theme === "system"
      ? matchMedia("(prefers-color-scheme: light)").matches
        ? "light"
        : "dark"
      : theme;
  syncMapBackdrop();
}
const tables = createAttributeTables(host, {
  snapshot: () => snapshot,
  error,
  changed: () => {
    if (initialized) channel.send({ kind: "state", state: tables.capture() });
  },
  refresh: async () => {
    await readSnapshot();
    await tables.render();
    channel.send({ kind: "refresh" });
  },
  detach: async () => {
    channel.send({ kind: "state", state: tables.capture() });
    channel.send({ kind: "dock" });
  },
});
const button = host.querySelector<HTMLButtonElement>("#table-popout")!;
button.textContent = "Dock";
button.setAttribute("aria-label", "Dock attribute tables");
button.title = "Return all attribute tabs to the main workspace";
async function start() {
  channel = await tableChannel(false, (message) => {
    if (message.kind === "map-frame") {
      if (mapBackdrop && typeof message.image === "string" &&
          message.image.startsWith("data:image/jpeg;base64,") &&
          backdrop.getAttribute("src") !== message.image) backdrop.src = message.image;
      return;
    }
    if (message.kind !== "state") return;
    pending = pending
      .then(async () => {
        await readSnapshot();
        await tables.receive(message.state);
        initialized = true;
      })
      .catch(error);
  });
  await readSnapshot();
  announced = true;
  channel.send({ kind: "ready", mapBackdrop });
  opaqueGlass.addEventListener("change", syncMapBackdrop);
  document.addEventListener("visibilitychange", syncMapBackdrop);
  const timer = setInterval(() => {
    if (!initialized || polling) return;
    polling = true;
    pending = pending
      .then(async () => {
        await readSnapshot();
        if (snapshot.revision !== lastRevision) {
          lastRevision = snapshot.revision;
          await tables.render(undefined, undefined, false);
        }
      })
      .catch(error)
      .finally(() => {
        polling = false;
      });
  }, 600);
  window.addEventListener("pagehide", () => {
    clearInterval(timer);
    opaqueGlass.removeEventListener("change", syncMapBackdrop);
    document.removeEventListener("visibilitychange", syncMapBackdrop);
    channel.dispose();
  });
  if (native) {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().onCloseRequested((event) => {
      event.preventDefault();
      channel.send({ kind: "state", state: tables.capture() });
      channel.send({ kind: "dock" });
    });
  }
}
void start().catch(error);
