import { call } from "./bridge";
import { mapLayers, layerVisible } from "./map-stack";
import { escape as esc, type Preferences, type MapLayer } from "./types";
import type { EngineContracts } from "./contracts";
import type { SpaceTimeView } from "./view";
type MapPreset = Exclude<
  EngineContracts["wmts_servers"]["result"],
  { dry_run: true }
>["presets"][number];
interface Host {
  preferences: Preferences;
  editService: (layer: MapLayer) => void;
  mapPresets: MapPreset[];
  capabilities: any;
  capabilitiesURL: string;
  mapUnavailable: boolean;
  view: Pick<SpaceTimeView, "resources" | "setBasemap" | "showCredits">;
  modal: (html: string, small?: boolean) => HTMLElement;
  head: (title: string) => string;
  closeModal: () => void;
  toast: (message: string, error?: boolean) => void;
  on: (selector: string, fn: (event: Event) => unknown) => void;
  task: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
  refresh: (render?: boolean) => Promise<void>;
  loadRasters: () => Promise<void>;
  cancelMap: () => Promise<void>;
  currentMapZoom: () => number;
}
/** Map configuration owns its reusable Preferences section and detail dialogs. */
export function createMapSettings(host: Host) {
  const {
    view,
    modal: openModal,
    head,
    closeModal,
    toast,
    on,
    task,
    refresh,
    loadRasters,
    cancelMap,
    currentMapZoom,
  } = host;
  let mapsPanel: HTMLElement | undefined;
  let navigation: { beforeOpen(): void; back(): Promise<void> } | undefined;
  let advancedOpen = false;
  const backToMaps = async () => {
    if (navigation) await navigation.back();
    else closeModal();
  };
  function modal(html: string, small?: boolean, back = navigation?.back) {
    if (mapsPanel?.isConnected) navigation?.beforeOpen();
    const root = openModal(html, small);
    if (back) {
      let returning = false;
      const resume = () => {
        if (returning) return;
        returning = true;
        void Promise.resolve()
          .then(back)
          .catch((error) => {
            returning = false;
            toast(String(error), true);
          });
      };
      root.addEventListener(
        "click",
        (event) => {
          if (
            !(event.target instanceof Element) ||
            !event.target.closest("[data-close]")
          )
            return;
          event.preventDefault();
          event.stopImmediatePropagation();
          resume();
        },
        { capture: true },
      );
      root.addEventListener(
        "keydown",
        (event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopImmediatePropagation();
          resume();
        },
        { capture: true },
      );
    }
    return root;
  }
  function mount(panel: HTMLElement, next: NonNullable<typeof navigation>) {
    mapsPanel = panel;
    navigation = next;
    renderMapSection(panel);
  }
  const $ = (selector: string) =>
    document.querySelector<HTMLElement>(selector)!;
  const input = (selector: string) => ($(selector) as HTMLInputElement).value;
  const check = (selector: string) => ($(selector) as HTMLInputElement).checked;
  const supportedRasterFormat = (format: string) =>
    ["image/png", "image/jpeg", "image/jpg", "image/jpgpng"].includes(
      format.toLowerCase(),
    );
  async function mapLayerMenu() {
    const stack = structuredClone(mapLayers(host.preferences));
    const render = () => {
      const zoom = currentMapZoom();
      modal(
        `${head("Map layers")}<p class="description">Bottom to top drawing order. Enable layers from any saved server. Zoom uses the standard 256-pixel Web Mercator scale; minimum is inclusive and maximum exclusive. Street imagery can cover 0–14, with aerial imagery at 14–30.</p><div class="notice">Current zoom: ${zoom.toFixed(2)} · approximately 1:${Math.round(591657527.6 / 2 ** zoom).toLocaleString()} at the equator, 96 dpi. Zoom controls visibility; the server matrix setting controls requested resolution.</div><div id="map-stack-list">${stack.map((l, i) => `<section class="map-stack-row" data-map-stack="${esc(l.id)}"><div class="row"><label class="check-row grow"><input data-map-enabled type="checkbox" ${l.config.enabled ? "checked" : ""}> ${esc(l.server_name)} · ${esc(l.config.layer)}</label><button data-map-up="${i}" title="Move layer up in drawing order" ${i === stack.length - 1 ? "disabled" : ""}>↑</button><button data-map-down="${i}" title="Move layer down in drawing order" ${i === 0 ? "disabled" : ""}>↓</button><button data-map-edit="${i}">Edit source</button><button data-map-remove="${i}" aria-label="Remove ${esc(l.name)}">×</button></div><label class="field">Layer name<input data-map-name value="${esc(l.name)}"></label><div class="modal-grid"><label class="field">Opacity / %<input data-map-opacity type="number" min="0" max="100" step="1" value="${l.opacity * 100}"></label><label class="field">Show from zoom<input data-map-min type="number" min="0" max="30" step="0.1" value="${l.min_zoom}"></label><label class="field">Hide at zoom<input data-map-max type="number" min="0" max="30" step="0.1" value="${l.max_zoom}"></label></div><small>${layerVisible(l, zoom) ? "Visible at current zoom" : "Hidden at current zoom"}${l.config.protocol === "cog" ? "" : ` · ${esc(l.config.follow_time ? "Timeline UTC day" : l.config.time || "Default date")}`}</small>${!l.config.protocol || l.config.protocol === "wmts" ? `<label class="check-row"><input data-map-follow type="checkbox" ${l.config.follow_time ? "checked" : ""}> Follow the timeline by UTC day</label><label class="check-row" title="Uses Cesium tiles for one standard Web Mercator layer"><input data-map-native type="checkbox" ${l.config.native_tiles ? "checked" : ""}> Use native Cesium tiles (experimental)</label>` : ""}</section>`).join("") || "<p>No map layers. Add layers using Map servers.</p>"}</div><footer><button id="stack-add">Map servers / add layer</button><span class="spacer"></span><button data-close>Cancel</button><button id="save-map-stack" class="primary">Apply layers</button></footer>`,
        true,
      );
      const capture = () => {
        $("#map-stack-list")
          .querySelectorAll<HTMLElement>("[data-map-stack]")
          .forEach((row, i) => {
            const value = (key: string) =>
              (row.querySelector(`[data-map-${key}]`) as HTMLInputElement)
                .value;
            stack[i].config.enabled = (
              row.querySelector("[data-map-enabled]") as HTMLInputElement
            ).checked;
            const follow = row.querySelector<HTMLInputElement>("[data-map-follow]");
            if (follow) stack[i].config.follow_time = follow.checked;
            const tiles = row.querySelector<HTMLInputElement>("[data-map-native]");
            if (tiles) stack[i].config.native_tiles = tiles.checked;
            stack[i].name = value("name");
            stack[i].opacity = Number(value("opacity")) / 100;
            stack[i].min_zoom = Number(value("min"));
            stack[i].max_zoom = Number(value("max"));
          });
      };
      const save = async () => {
        capture();
        await cancelMap();
        host.preferences = await call("preferences", {
          preferences: { map_layers: stack },
        });
        host.mapUnavailable = false;
        await refresh(false);
        await loadRasters();
      };
      $("#map-stack-list").addEventListener("click", (e) => {
        const b = (e.target as Element).closest<HTMLElement>("button");
        if (!b) return;
        capture();
        const perform = async () => {
          if (b.dataset.mapEdit !== undefined) {
            await save();
            const l = stack[Number(b.dataset.mapEdit)];
            if (l.config.protocol && l.config.protocol !== "wmts") host.editService(l);
            else await mapMenu(undefined, l);
            return;
          }
          const up = b.dataset.mapUp,
            down = b.dataset.mapDown,
            remove = b.dataset.mapRemove;
          if (up !== undefined) {
            const i = Number(up);
            [stack[i], stack[i + 1]] = [stack[i + 1], stack[i]];
          }
          if (down !== undefined) {
            const i = Number(down);
            [stack[i], stack[i - 1]] = [stack[i - 1], stack[i]];
          }
          if (remove !== undefined) stack.splice(Number(remove), 1);
          render();
        };
        void perform().catch((e) => toast(String(e), true));
      });
      on("#save-map-stack", async () => {
        await save();
        await backToMaps();
      });
      on("#stack-add", async () => {
        await save();
        await wmtsMenu();
      });
    };
    render();
  }

  async function mapMenu(
    draft?: Parameters<typeof wmtsMenu>[0],
    editing?: MapLayer,
  ) {
    if (draft || editing) return wmtsMenu(draft, editing);
    if (navigation) return navigation.back();
    return renderMapSection();
  }
  function quickPreferences(): Partial<Preferences> {
    const choice = (document.querySelector("#map-quick-pick") as HTMLSelectElement | null)?.value || "custom";
    if (choice === "custom") return {};
    const stack = mapLayers(host.preferences).filter(layer => layer.id !== "quick-map").map(layer => ({...layer, config: {...layer.config, enabled: false}}));
    const preset = host.mapPresets.find(p => `preset:${p.id}` === choice);
    if (preset) stack.push({id: "quick-map", name: preset.name, server_name: preset.name, config: {...preset.config, enabled: true}, opacity: 1, min_zoom: 0, max_zoom: 30});
    return {basemap: choice === "streets" ? "streets" : "none", map: {...host.preferences.map, enabled: false}, map_layers: stack};
  }

  function renderMapSection(panel?: HTMLElement) {
    const custom = mapLayers(host.preferences).filter(
      (l) => l.config.enabled,
    ).length;
    const active = mapLayers(host.preferences).filter(layer => layer.config.enabled);
    const preset = active.length === 1 && host.mapPresets.find(p => Object.keys({...p.config, ...active[0].config}).every(key => key === "enabled" || JSON.stringify((p.config as any)[key]) === JSON.stringify((active[0].config as any)[key])));
    const choice = custom ? (preset && host.preferences.basemap !== "streets" ? `preset:${preset.id}` : "custom") : host.preferences.basemap === "streets" ? "streets" : "none";
    const html = `${head("Map")}<label class="field">Choose a map<select id="map-quick-pick"><option value="none" ${choice === "none" ? "selected" : ""}>Offline geography · no online map</option><option value="streets" ${choice === "streets" ? "selected" : ""}>Streets · OpenFreeMap</option>${host.mapPresets.map(p => `<option value="preset:${esc(p.id)}" ${choice === `preset:${p.id}` ? "selected" : ""}>${esc(p.name)}</option>`).join("")}<option value="custom" ${choice === "custom" ? "selected" : ""}>My configured layers</option></select></label><input id="streets-enabled" type="checkbox" hidden ${host.preferences.basemap === "streets" ? "checked" : ""}><p id="map-choice-description" class="description"></p><div class="row"><button id="custom-map-layers">Manage layers…</button><button id="custom-map-server">Add or edit a map server…</button></div>${view.resources?.status.basemapError ? `<p class="error">${esc(view.resources.status.basemapError)}</p><button id="retry-streets">Retry map</button>` : ""}<details class="map-advanced"><summary>Loading, cache and credits</summary><div class="row"><button id="basemap-cache">Loading and cache…</button><button id="basemap-credits">Map credits</button></div><button id="maps-cache-clear">Clear map cache…</button><p class="description">Layer order, opacity, zoom limits and server authentication are grouped in Manage layers and the server editor.</p></details><footer><button data-close>Cancel</button><span class="spacer"></span><button id="apply-basemap" class="primary">Apply</button></footer>`;
    if (panel) {
      panel.innerHTML = html;
      panel.querySelector(".modal-head, header")?.remove();
      panel.querySelector("footer")?.remove();
      panel.insertAdjacentHTML(
        "afterbegin",
        '<p class="description">Pick a built-in map to get started. Save preferences applies your choice. Online services require a network connection; your data stays in the workspace.</p>',
      );
    } else modal(html);
    const quick = $("#map-quick-pick") as HTMLSelectElement;
    const describe = () => {
      ($("#streets-enabled") as HTMLInputElement).checked = quick.value === "streets";
      const selected = host.mapPresets.find(p => `preset:${p.id}` === quick.value);
      $("#map-choice-description").textContent = selected ? `${selected.description} ${selected.coverage} ${selected.license}` : quick.value === "streets" ? "Worldwide streets · OpenFreeMap Positron. Automatic detail as you zoom; no account or API key." : quick.value === "none" ? "Use the bundled offline geography without online map imagery." : "Keep your configured map layers, order, opacity and zoom rules.";
    };
    quick.addEventListener("change", describe);
    describe();
    const advanced = $(".map-advanced") as HTMLDetailsElement;
    advanced.open = advancedOpen;
    advanced.addEventListener("toggle", () => {
      advancedOpen = advanced.open;
    });
    on("#custom-map-server", () => wmtsMenu());
    on("#custom-map-layers", mapLayerMenu);
    on("#basemap-cache", mapCacheMenu);
    on("#maps-cache-clear", () => confirmClearMapCache(backToMaps));
    on("#basemap-credits", () => view.showCredits());
    if (view.resources?.status.basemapError)
      on("#retry-streets", async () => {
        await view.setBasemap("none");
        await view.setBasemap("streets");
        if (!panel) closeModal();
      });
    if (!panel)
      on("#apply-basemap", async () => {
        host.preferences = await call("preferences", {
          preferences: quickPreferences(),
        });
        closeModal();
        await refresh(false);
        await loadRasters();
      });

  }

  async function wmtsMenu(
    draft?: {
      servers: any[];
      selected: string;
      config: Preferences["map"];
    },
    editing?: MapLayer,
  ) {
    const catalog = await call("wmts_servers");
    host.mapPresets = catalog.presets;
    const library = draft || catalog;
    type Server = {
      id: string;
      name: string;
      config: Preferences["map"];
    };
    const servers: Server[] = library.servers.map((s: Server) => ({
      ...s,
      config: { ...s.config },
    }));
    const initialConfig =
      draft?.config || editing?.config || host.preferences.map;
    let selected =
      draft?.selected ||
      servers.find(
        (s) =>
          s.config.url === initialConfig.url &&
          s.config.layer === initialConfig.layer &&
          s.config.matrix_set === initialConfig.matrix_set,
      )?.id ||
      servers.find((s) => s.config.url === initialConfig.url)?.id ||
      "";
    if (!selected) {
      selected = `workspace-${crypto.randomUUID()}`;
      servers.push({
        id: selected,
        name: initialConfig.url ? "Current workspace map" : "New map server",
        config: { ...initialConfig },
      });
    }
    let c = { ...(draft?.config || editing?.config || host.preferences.map) };
    if (!c.url) c.enabled = true;
    let caps: any = host.capabilitiesURL === c.url ? host.capabilities : null;
    let requestGeneration = 0;
    const selectedLayers = new Map<string, { name: string; server_name: string; config: Preferences["map"] }>();
    const dialog = modal(
      `${head("Map server")}<div class="map-server-fields"><p class="description">Choose a saved service or enter its URL, read the available layers, then select one or more layers. Switch servers to select layers from several services before adding them.</p><div class="row"><label class="field grow">Map source<select id="wmts-server"></select></label><button id="add-wmts-server">Add server</button><button id="remove-wmts-server">Remove</button></div><div class="row map-navigation"><button id="map-stack-settings">Map layers…</button><button id="map-credits">Map credits</button></div><div id="wmts-source-info" class="notice" hidden></div><label class="field">Server name<input id="wmts-server-name"></label><label class="field">Capabilities or service URL<input id="wmts-url" placeholder="https://…/WMTSCapabilities.xml"></label><div class="row"><button id="inspect-wmts">Find available layers</button><span class="spacer"></span><label class="check-row"><input id="map-enabled" type="checkbox"> Show map</label></div><div id="wmts-layer-status" role="status" class="description"></div><div id="wmts-fields" style="margin-top:12px"></div><fieldset id="wmts-multi-layers" hidden><legend>Add layers from this server</legend><div id="wmts-layer-choices"></div></fieldset><p id="wmts-selected-count" role="status" class="description"></p><details class="map-connection-options"><summary>Connection options</summary><div class="row"><button id="wmts-auth">Authentication…</button><button id="wmts-cache">Loading and cache…</button><button id="save-wmts-server">Save connection only</button></div><p class="description">Connections stay on this computer. Layer order, opacity and zoom limits are in Manage layers.</p></details></div><footer><button data-close>Back to Maps</button><span class="spacer"></span><button id="add-map-layer">Add selected layers</button><button id="apply-map" class="primary">Use this map</button></footer>`,
      false,
    );
    dialog.querySelector(".modal")!.classList.add("map-server-dialog");
    const menuOwner = $("#wmts-server");
    const alive = () => document.querySelector("#wmts-server") === menuOwner;
    const server = () => servers.find((s) => s.id === selected)!;
    const capture = () => {
      c.url = input("#wmts-url").trim();
      c.enabled = check("#map-enabled");
      if ($("#wmts-layer")) c.layer = input("#wmts-layer");
      if ($("#wmts-matrix")) c.matrix_set = input("#wmts-matrix");
      if ($("#wmts-style")) c.style = input("#wmts-style");
      if ($("#wmts-format")) c.format = input("#wmts-format");
      if ($("#wmts-time")) c.time = input("#wmts-time");
      if ($("#wmts-level"))
        c.level =
          input("#wmts-level") === "" ? null : Number(input("#wmts-level"));
      server().name = input("#wmts-server-name").trim();
      server().config = { ...c };
      const queued = selectedLayers.get(JSON.stringify([c.url, c.layer]));
      if (queued) {
        queued.config = {...c, enabled: true};
        queued.server_name = server().name;
      }
    };
    const options = () => {
      if (!alive()) return;
      $("#wmts-server").innerHTML =
        '<optgroup label="Saved servers">' +
        servers
          .map(
            (s) =>
              `<option value="${esc(s.id)}" ${s.id === selected ? "selected" : ""}>${esc(s.name)}</option>`,
          )
          .join("") +
        "</optgroup>";
      ($("#remove-wmts-server") as HTMLButtonElement).disabled =
        servers.length === 0;
    };
    const selectionStatus = () => {
      $("#wmts-selected-count").textContent = selectedLayers.size ? `${selectedLayers.size} layers selected across servers` : "Select layers below, or add the current layer.";
      ($("#add-map-layer") as HTMLButtonElement).disabled = !selectedLayers.size && (!c.layer || !c.matrix_set);
    };
    const fields = () => {
      if (!alive()) return;
      const ready = !!input("#wmts-url").trim() && !!c.layer && !!c.matrix_set;
      $("#inspect-wmts").classList.toggle("primary", !ready);
      ($("#inspect-wmts") as HTMLButtonElement).disabled =
        !input("#wmts-url").trim();
      $("#apply-map").classList.toggle("primary", ready);
      ($("#apply-map") as HTMLButtonElement).disabled = !ready;
      ($("#add-map-layer") as HTMLButtonElement).disabled = !ready;
      ($("#save-wmts-server") as HTMLButtonElement).disabled =
        !input("#wmts-url").trim();
      const preset = host.mapPresets.find(
        (p) => p.config.url === c.url && p.config.layer === c.layer,
      );
      const info = $("#wmts-source-info");
      info.hidden = !preset;
      info.innerHTML = preset
        ? `<strong>${esc(preset.name)}</strong><p>${esc(preset.description)} ${esc(preset.coverage)}</p><p>${esc(preset.license)}</p>${preset.credits.map((credit) => `<a href="${esc(credit.url)}" target="_blank" rel="noopener noreferrer">${esc(credit.text)}</a>`).join(" · ")}`
        : "";
      const layers =
        caps?.layers.filter((l: any) =>
          l.formats.some(supportedRasterFormat),
        ) || [];
      const choices = $("#wmts-layer-choices");
      $("#wmts-multi-layers").hidden = !layers.length;
      choices.innerHTML = layers.map((l: any) => `<label class="check-row"><input type="checkbox" data-wmts-select="${esc(l.id)}" ${selectedLayers.has(JSON.stringify([c.url, l.id])) ? "checked" : ""}> ${esc(l.title || l.id)}</label>`).join("");
      choices.querySelectorAll<HTMLInputElement>("[data-wmts-select]").forEach(box => box.addEventListener("change", () => {
        capture();
        const layer = layers.find((l: any) => l.id === box.dataset.wmtsSelect);
        const key = JSON.stringify([c.url, layer.id]);
        if (!box.checked) selectedLayers.delete(key);
        else selectedLayers.set(key, {
          name: `${server().name} · ${layer.title || layer.id}`, server_name: server().name,
          config: layer.id === c.layer ? {...c, enabled: true} : {...c, enabled: true, layer: layer.id, matrix_set: layer.matrix_sets[0] || "", format: layer.formats.find(supportedRasterFormat) || "", style: layer.style, time: "", level: null},
        });
        selectionStatus();
      }));
      selectionStatus();
      const layer = layers.find((l: any) => l.id === c.layer) || layers[0];
      if (!layer) {
        $("#wmts-fields").innerHTML =
          `<label class="field">Layer<input id="wmts-current-layer" readonly value="${esc(c.layer || "No layer selected")}"></label>`;
        $("#wmts-layer-status").textContent = caps
          ? "This service has no supported PNG/JPEG layers."
          : "Read capabilities to browse all imagery layers. Your current layer is shown below.";
        return;
      }
      c.layer = layer.id;
      if (!layer.matrix_sets.includes(c.matrix_set)) {
        c.matrix_set = layer.matrix_sets[0] || "";
        c.level = null;
      }
      if (!layer.formats.includes(c.format))
        c.format = layer.formats.find(supportedRasterFormat) || "";
      if (!c.style) c.style = layer.style;
      $("#inspect-wmts").classList.toggle("primary", !c.layer || !c.matrix_set);
      $("#apply-map").classList.toggle("primary", !!c.layer && !!c.matrix_set);
      ($("#apply-map") as HTMLButtonElement).disabled =
        !c.layer || !c.matrix_set;
      ($("#add-map-layer") as HTMLButtonElement).disabled =
        !c.layer || !c.matrix_set;
      const time = layer.dimensions.find(
        (d: any) => d.name.toLowerCase() === "time",
      );
      selectionStatus();
      $("#wmts-layer-status").textContent =
        `${layers.length.toLocaleString()} imagery layers available`;
      $("#wmts-fields").innerHTML =
        `<div class="modal-grid"><label class="field wide">Layer<select id="wmts-layer">${layers.map((l: any) => `<option value="${esc(l.id)}" ${l.id === c.layer ? "selected" : ""}>${esc(l.title || l.id)} · ${esc(l.id)}</option>`).join("")}</select></label><label class="field">Matrix set<select id="wmts-matrix">${layer.matrix_sets.map((id: string) => `<option ${id === c.matrix_set ? "selected" : ""}>${esc(id)}</option>`).join("")}</select></label><label class="field">Resolution<select id="wmts-level"><option value="">Automatic / screen resolution</option>${(caps.matrix_sets.find((m: any) => m.id === c.matrix_set)?.matrices || []).map((m: any, i: number) => `<option value="${i}" ${c.level === i ? "selected" : ""}>${esc(m.id)} · scale 1:${Math.round(m.scale).toLocaleString()}</option>`).join("")}</select></label><label class="field">Time dimension<input id="wmts-time" value="${esc(c.time)}" placeholder="${esc(time?.default || "Provider default")}"><small class="muted">${esc(time?.values?.slice(0, 3).join(", ") || "This layer has no advertised time dimension")}</small></label><label class="field">Style<input id="wmts-style" value="${esc(c.style)}"></label><label class="field">Format<select id="wmts-format">${layer.formats
          .filter(supportedRasterFormat)
          .map(
            (f: string) =>
              `<option ${f === c.format ? "selected" : ""}>${esc(f)}</option>`,
          )
          .join("")}</select></label></div>`;
      $("#wmts-layer").addEventListener("change", () => {
        capture();
        c.matrix_set = "";
        c.level = null;
        c.style = "";
        c.time = "";
        fields();
      });
      $("#wmts-matrix").addEventListener("change", () => {
        capture();
        c.level = null;
        fields();
      });
    };
    const read = async () => {
      capture();
      const url = c.url,
        generation = ++requestGeneration;
      $("#wmts-layer-status").textContent = "Loading imagery layers…";
      try {
        const result = await call("wmts_capabilities", { url });
        if (
          !alive() ||
          generation !== requestGeneration ||
          input("#wmts-url").trim() !== url
        )
          return;
        caps = result;
        host.capabilities = result;
        host.capabilitiesURL = url;
        fields();
      } catch (error) {
        if (alive() && generation === requestGeneration)
          $("#wmts-layer-status").textContent =
            `Layers unavailable: ${error}. Check the URL or authentication, then read capabilities again.`;
      }
    };
    const show = () => {
      if (!alive()) return;
      requestGeneration++;
      $("#wmts-server-name").setAttribute("value", server().name);
      ($("#wmts-server-name") as HTMLInputElement).value = server().name;
      ($("#wmts-url") as HTMLInputElement).value = c.url;
      ($("#map-enabled") as HTMLInputElement).checked = c.enabled;
      caps = host.capabilitiesURL === c.url ? host.capabilities : null;
      options();
      fields();
      if (!caps && c.enabled && c.url) void read();
    };
    const persist = async () => {
      capture();
      await call("wmts_servers", { settings: { servers: servers.filter(s => s.config.url.trim()) } });
      options();
      toast("Map server saved on this computer");
    };
    $("#wmts-server").addEventListener("change", () => {
      capture();
      const choice = input("#wmts-server");
      if (choice.startsWith("builtin:")) {
        const preset = host.mapPresets.find((p) => p.id === choice.slice(8))!;
        const existing = servers.find(
          (s) => JSON.stringify(s.config) === JSON.stringify(preset.config),
        );
        if (!existing && servers.length >= 32) {
          toast(
            "At most 32 saved map servers. Remove an entry before adding another.",
            true,
          );
          options();
          return;
        }
        selected =
          existing?.id ||
          (servers.some((s) => s.id === preset.id)
            ? `server-${crypto.randomUUID()}`
            : preset.id);
        if (!existing) {
          servers.push({
            id: selected,
            name: preset.name,
            config: { ...preset.config },
          });
        }
      } else selected = choice;
      c = { ...server().config };
      show();
    });
    $("#wmts-url").addEventListener("input", () => {
      requestGeneration++;
      caps = null;
      c.layer = "";
      c.matrix_set = "";
      fields();
    });
    on("#inspect-wmts", read);
    on("#add-wmts-server", () => {
      capture();
      if (servers.length >= 32) throw new Error("At most 32 saved map servers");
      selected = `server-${crypto.randomUUID()}`;
      c = {
        protocol: "wmts",
        follow_time: false,
        native_tiles: false,
        url: "",
        layer: "",
        matrix_set: "",
        style: "",
        format: "image/png",
        time: "",
        enabled: false,
        level: null,
      };
      servers.push({ id: selected, name: "New WMTS server", config: { ...c } });
      show();
      $("#wmts-url").focus();
    });
    on("#remove-wmts-server", async () => {
      requestGeneration++;
      const i = servers.findIndex((s) => s.id === selected);
      servers.splice(i, 1);
      await call("wmts_servers", { settings: { servers: servers.filter(s => s.config.url.trim()) } });
      if (!servers.length) {
        closeModal();
        await mapMenu();
        return;
      }
      selected = servers[0].id;
      c = { ...server().config };
      show();
    });
    on("#save-wmts-server", persist);
    on("#wmts-auth", () => {
      capture();
      return authenticationMenu(c.url, () =>
        mapMenu({ servers, selected, config: c }, editing),
      );
    });
    on("#wmts-cache", mapCacheMenu);
    on("#map-stack-settings", mapLayerMenu);
    on("#map-credits", () => {
      closeModal();
      view.showCredits();
    });
    on("#add-map-layer", async () => {
      capture();
      const additions = selectedLayers.size ? [...selectedLayers.values()] : [{name: `${server().name} · ${c.layer}`, server_name: server().name, config: {...c, enabled: true}}];
      if (additions.some(layer => !layer.config.layer || !layer.config.matrix_set))
        throw new Error("Read capabilities and choose a layer and matrix set first");
      await persist();
      const stack = structuredClone(mapLayers(host.preferences));
      for (const layer of additions) stack.push({
        ...layer, id: `layer-${crypto.randomUUID()}`, opacity: 1, min_zoom: 0, max_zoom: 30,
      });
      await cancelMap();
      host.preferences = await call("preferences", {
        preferences: { map_layers: stack },
      });
      host.mapUnavailable = false;
      await refresh(false);
      await loadRasters();
      await mapLayerMenu();
    });
    on("#apply-map", async () => {
      capture();
      if (c.enabled && (!c.layer || !c.matrix_set))
        throw new Error(
          "Read capabilities and choose a layer and matrix set first",
        );
      await persist();
      await cancelMap();
      let stack = host.preferences.map_layers
        ? structuredClone(host.preferences.map_layers)
        : null;
      if (editing || stack) {
        stack ??= structuredClone(mapLayers(host.preferences));
        const targetId = editing?.id || stack[0]?.id || "legacy-map";
        const index = stack.findIndex((l) => l.id === targetId);
        const layer = {
          ...(index >= 0
            ? stack[index]
            : {
                id: "legacy-map",
                name: c.layer,
                opacity: 1,
                min_zoom: 0,
                max_zoom: 30,
              }),
          server_name: server().name,
          config: { ...c },
        };
        if (index >= 0) stack[index] = layer;
        else stack.unshift(layer);
      }
      host.preferences = {
        ...host.preferences,
        map: { ...c },
        map_layers: stack,
      };
      await call("preferences", { preferences: host.preferences });
      closeModal();
      await refresh(false);
      host.mapUnavailable = false;
      await loadRasters();
      if (navigation) await backToMaps();
    });
    show();
  }

  async function authenticationMenu(
    url: string,
    returnToMenu?: () => Promise<void>,
  ) {
    const auth = await task("Checking native authentication…", () =>
      call<any>("wmts_auth_status"),
    );
    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      throw new Error("Enter a valid HTTPS map server URL first.");
    }
    const profile = auth.profiles.find((p: any) => p.origin === origin);
    const kind = auth.platform_kind;
    const labels: Record<string, string> = {
      "macos-keychain": "Keychain certificate subject name",
      "windows-store": "CurrentUser\\MY\\ + 40-digit certificate thumbprint",
      pkcs11: "PKCS#11 certificate URI (type=cert)",
    };
    modal(
      `${head("Map authentication")}<p class="description">${esc(auth.notice)}</p><div class="notice">${auth.automatic ? "Default: automatic TLS client-certificate detection. The OS/card provider handles PIN prompts. Public servers do not prompt." : "Automatic smartcard detection is unavailable on this platform. Public maps work normally; protected maps need compatible PKCS#11 middleware and an explicit certificate URI."}</div><label class="field">HTTPS server origin<input id="auth-origin" value="${esc(origin)}" placeholder="https://maps.example.org"></label><label class="field">Authentication<select id="auth-mode"><option value="automatic" ${!profile ? "selected" : ""}>${auth.automatic ? "Automatic (default)" : "No override (default)"}</option><option value="identity" ${profile && profile.kind !== "disabled" ? "selected" : ""}>Specific client identity</option><option value="disabled" ${profile?.kind === "disabled" ? "selected" : ""}>No client certificate</option></select></label><label class="field" id="auth-identity-field">${esc(labels[kind])}<input id="auth-identity" value="${esc(profile?.identity || "")}" autocomplete="off" spellcheck="false" placeholder="${kind === "pkcs11" ? "pkcs11:token=My%20Card;id=%01;type=cert" : ""}"></label><p class="description">Overrides stay on this computer and apply only to the exact HTTPS host and port. PINs and private keys are never stored in TimeScope or shared workspaces. Servers on other origins require their own authentication. Cached imagery can remain visible without the card.</p>${!auth.transport_available ? `<div class="notice error">${esc(auth.unavailable_reason)}</div>` : ""}<footer><button id="auth-back">Back</button><button id="auth-reset">Forget session choices</button><span class="spacer"></span><button id="auth-save" class="primary">Save</button></footer>`,
    );
    const update = () => {
      $("#auth-identity-field").hidden = input("#auth-mode") !== "identity";
    };
    $("#auth-mode").addEventListener("change", update);
    update();
    const back = async () => {
      await (returnToMenu ? returnToMenu() : mapMenu());
    };
    on("#auth-back", back);
    on("#auth-reset", async () => {
      await cancelMap();
      await call("wmts_auth_reset");
      toast(
        "Authentication sessions closed; cached imagery remains on this device.",
      );
    });
    on("#auth-save", async () => {
      const origin = input("#auth-origin");
      await cancelMap();
      if (input("#auth-mode") === "automatic")
        await call("wmts_auth_remove", { origin });
      else
        await call("wmts_auth_set", {
          profile: {
            origin,
            kind: input("#auth-mode") === "disabled" ? "disabled" : kind,
            identity:
              input("#auth-mode") === "disabled" ? "" : input("#auth-identity"),
          },
        });
      host.capabilities = null;
      host.mapUnavailable = false;
      toast("Local map authentication updated");
      await back();
    });
  }

  async function mapCacheMenu() {
    const info = await call("wmts_access"),
      s = info.settings;
    modal(
      `${head("Map cache and loading")}<p class="description">TimeScope uses previously downloaded WMTS tiles and capabilities when the network is unavailable, even after they expire.</p><p class="notice">${(info.bytes / 1048576).toFixed(1)} MiB cached</p><details><summary>Cache location and details</summary><p class="mono cache-path">${esc(info.directory)}</p><p class="description">Tiles and capabilities are cached directly; no proxy, service or listening port is involved. Cache files are independent of saved workspaces.</p></details><div class="modal-grid"><label class="field">Concurrent downloads<input id="cache-concurrency" type="number" min="1" max="32" value="${s.concurrency}"></label><label class="field">Request interval<input id="cache-interval" type="number" min="0" max="60000" value="${s.request_interval_ms}"><small>Milliseconds · 0 adds no delay</small></label><label class="field">Disk cache limit<input id="cache-limit" type="number" min="0" value="${s.cache_limit_mb}"><small>MiB · 0 is unlimited</small></label><label class="field">Tile freshness<input id="cache-days" type="number" min="1" max="3650" value="${s.tile_ttl_days}"><small>Days</small></label></div><label class="check-row"><input id="cache-offline" type="checkbox" ${s.offline ? "checked" : ""}> Use cached maps only / no network access</label><p class="description">Provider terms and HTTP rate limits still apply. The optional request interval is useful for restrained testing; normal loading defaults to no delay. Cache is oldest-file evicted when over its size limit. Cache-only mode skips network requests entirely.</p><button id="cache-clear">Clear map cache…</button><footer><button data-close>Cancel</button><span class="spacer"></span><button id="cache-save" class="primary">Save settings</button></footer>`,
      true,
    );
    on("#cache-save", async () => {
      await call("wmts_access", {
        settings: {
          concurrency: Number(input("#cache-concurrency")),
          request_interval_ms: Number(input("#cache-interval")),
          cache_limit_mb: Number(input("#cache-limit")),
          tile_ttl_days: Number(input("#cache-days")),
          offline: check("#cache-offline"),
        },
      });
      host.mapUnavailable = false;
      toast("Local map loading/cache settings saved");
      await backToMaps();
    });
    on("#cache-clear", () => confirmClearMapCache(mapCacheMenu));
  }
  function confirmClearMapCache(back: () => Promise<void>) {
    modal(
      `${head("Clear map cache?")}<p>Remove downloaded map tiles and capabilities from this computer. Previously viewed imagery will need a new download.</p><footer><button data-close>Cancel</button><span class="spacer"></span><button id="confirm-cache-clear">Clear cache</button></footer>`,
      true,
      back,
    );
    on("#confirm-cache-clear", async () => {
      await cancelMap();
      await call("wmts_cache_clear");
      host.capabilities = null;
      toast("Map cache cleared");
      await back();
    });
  }
  return { quickPreferences, mapMenu, mapLayerMenu, mount };
}
