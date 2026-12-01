import { call } from "./bridge";
import { escape as esc, type SceneState } from "./types";
import "./layer-symbology.css";

export type LayerStyles = NonNullable<SceneState["layer_styles"]>;
type LayerStyle = LayerStyles[string];
type Marker = Extract<LayerStyle, { mode: "single" }>["symbol"];
type Shape = Marker["shape"];

const shapes: Shape[] = ["circle", "square", "diamond"];
const categoryColors = [
  "#3071b7", "#c65727", "#258461", "#854da0", "#a44259", "#866509",
  "#2d7990", "#926d8e", "#797539", "#5052ad", "#ba527d", "#586770",
];
const missing = "#707986";
const ramps: Record<string, [string, string, string]> = {
  "Blue to gold": ["#253494", "#21918c", "#fde725"],
  "Purple to orange": ["#542788", "#c9a8c1", "#b35806"],
  "Blue to red": ["#2166ac", "#f7f7f7", "#b2182b"],
};
const numericFields = new Set(["value", "altitude_m", "lat", "lon"]);
const fieldName = (name: string) => ({
  entity: "Entity", category: "Category", value: "Value",
  lat: "Latitude", lon: "Longitude", altitude_m: "Altitude (m)",
}[name] ?? name.replace(/^attribute:/, ""));
const marker = (color: string, shape: Shape = "circle"): Marker => ({color, shape});
const valueText = (value: number) => Number(value.toPrecision(6)).toString();
const utf8 = new TextEncoder();
const fitsStyleKey = (key: string) => key.length <= 8192 && utf8.encode(key).length <= 8192;

function swatch(symbol: Marker) {
  return `<i class="symbol-swatch symbol-${symbol.shape}" style="background:${esc(symbol.color)}" aria-hidden="true"></i>`;
}
function symbolItem(symbol: Marker, label: string) {
  return `<span class="legend-item">${swatch(symbol)}<span class="legend-label">${esc(label)}</span></span>`;
}
function rampPreview(style: Extract<LayerStyle, { mode: "ramp" }>) {
  const [minimum, maximum] = [valueText(style.minimum), valueText(style.maximum)];
  const exact = minimum === maximum;
  return `<div class="symbol-ramp" style="background:linear-gradient(to right,${style.colors.map(esc).join(",")})"></div><div class="symbol-ramp-range"><span title="${style.minimum}">${exact ? style.minimum : minimum}</span><span title="${style.maximum}">${exact ? style.maximum : maximum}</span></div>`;
}
function symbols(style: LayerStyle) {
  switch (style.mode) {
    case "single":
      return symbolItem(style.symbol, "All events");
    case "categories":
      return Object.entries(style.classes).map(([name, symbol]) => symbolItem(symbol, name)).join("") +
        symbolItem(style.other, "Other") + symbolItem(marker(missing, style.other.shape), "Missing value");
    case "ramp":
      return rampPreview(style) + symbolItem(marker(missing, style.shape), "Missing value");
  }
}

export function layerSymbolLegend(source: string, style: LayerStyle) {
  const field = "field" in style ? ` · ${esc(fieldName(style.field))}` : "";
  return `<section class="layer-symbol-legend"><strong>${esc(source || "Unattributed data")}${field}</strong>${symbols(style)}</section>`;
}

function shapePicker(shape: Shape, label = "Shape") {
  return `<select data-symbol-shape aria-label="${esc(label)}">${shapes.map(option =>
    `<option ${shape === option ? "selected" : ""}>${option}</option>`).join("")}</select>`;
}
function symbolPicker(symbol: Marker, label: string) {
  return `<input type="color" data-symbol-color aria-label="${esc(label)} color" value="${esc(symbol.color)}">${shapePicker(symbol.shape, `${label} shape`)}`;
}
function readMarker(parent: ParentNode): Marker {
  return marker(
    parent.querySelector<HTMLInputElement>("[data-symbol-color]")!.value,
    parent.querySelector<HTMLSelectElement>("[data-symbol-shape]")!.value as Shape,
  );
}

interface Editor {
  source: string;
  current: LayerStyle | undefined;
  modal: (html: string) => HTMLElement;
  head: (title: string) => string;
  close: () => void;
  apply: (style?: LayerStyle) => Promise<void>;
}

export async function editLayerSymbology({source, current, modal, head, close, apply}: Editor) {
  const panel = modal(`${head("Symbolize layer")}<p class="description">${esc(source || "Unattributed data")}</p>
    <form id="symbolize-form"><label class="field">Style<select id="symbolize-mode">
    <option value="default">Workspace default</option><option value="single">Single symbol</option>
    <option value="categories">Categories</option><option value="ramp">Numeric ramp</option></select></label>
    <p class="description">Custom symbols are shown in the Points display.</p>
    <div id="symbolize-options"></div><div id="symbolize-preview" aria-label="Symbol preview"></div>
    <p class="error" role="alert"></p><footer><button type="button" data-close>Cancel</button>
    <span class="spacer"></span><button class="primary" type="submit">Apply</button></footer></form>`);
  const form = panel.querySelector<HTMLFormElement>("#symbolize-form")!;
  const mode = form.querySelector<HTMLSelectElement>("#symbolize-mode")!;
  const options = form.querySelector<HTMLElement>("#symbolize-options")!;
  const preview = form.querySelector<HTMLElement>("#symbolize-preview")!;
  const issue = form.querySelector<HTMLElement>('[role="alert"]')!;
  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  mode.value = current?.mode ?? "default";
  let ticket = 0;
  let ready = false;
  let applying = false;
  let columnsRequest: Promise<string[]> | undefined;
  let categoryNames: string[] = [];
  const fieldInput = () => options.querySelector<HTMLSelectElement>("#symbolize-field")!;
  const settings = () => options.querySelector<HTMLElement>("#symbolize-field-settings")!;

  function draft(): LayerStyle | undefined {
    if (mode.value === "single") return {mode: "single", symbol: readMarker(options)};
    if (mode.value === "categories") {
      const rows = [...settings().querySelectorAll<HTMLElement>("[data-category-row]")];
      const classes = Object.fromEntries(categoryNames.map((name, i) => [name, readMarker(rows[i])]));
      return {mode: "categories", field: fieldInput().value, classes, other: readMarker(rows[rows.length - 1])};
    }
    if (mode.value === "ramp") {
      const value = (id: string) => settings().querySelector<HTMLInputElement>(`#${id}`)!.valueAsNumber;
      const minimum = value("symbolize-minimum"), maximum = value("symbolize-maximum");
      if (!Number.isFinite(minimum) || !Number.isFinite(maximum) || minimum >= maximum)
        throw Error("The maximum must be greater than the minimum.");
      const ramp = settings().querySelector<HTMLSelectElement>("#symbolize-ramp")!.value;
      const colors = ramps[ramp] ?? (current?.mode === "ramp" ? current.colors : ramps["Blue to gold"]);
      const shape = settings().querySelector<HTMLSelectElement>("[data-symbol-shape]")!.value as Shape;
      return {mode: "ramp", field: fieldInput().value, minimum, maximum, colors, shape};
    }
  }

  function updatePreview() {
    issue.textContent = "";
    submit.disabled = !ready || applying;
    preview.innerHTML = "";
    if (!ready) return;
    try {
      const style = draft();
      if (style) preview.innerHTML = symbols(style);
    } catch (error) {
      issue.textContent = (error as Error).message;
      submit.disabled = true;
    }
  }

  async function loadField() {
    const request = ++ticket;
    ready = false;
    updatePreview();
    const content = settings();
    const field = fieldInput().value;
    if (!field) {
      content.textContent = "This layer has no fields for this style.";
      return;
    }
    content.textContent = "Reading layer values…";
    try {
      if (mode.value === "categories") {
        const result = await call("aggregate", {source, apply_filter: false, group_by: field, limit: 14});
        if (request !== ticket || !panel.isConnected) return;
        const previous = current?.mode === "categories" && current.field === field ? current : undefined;
        const names = result.groups.flatMap(row =>
          typeof row.key === "string" && row.key && fitsStyleKey(row.key) ? [row.key] : []);
        categoryNames = [...new Set([...Object.keys(previous?.classes ?? {}), ...names])].slice(0, 12);
        content.innerHTML = categoryNames.map((name, i) =>
          `<div class="symbol-category" data-category-row><span>${esc(name)}</span>${symbolPicker(
            previous && Object.hasOwn(previous.classes, name) ? previous.classes[name] : marker(categoryColors[i]), name
          )}</div>`).join("") +
          `<div class="symbol-category" data-category-row><span>Other</span>${symbolPicker(previous?.other ?? marker("#626f81"), "Other")}</div>`;
      } else {
        const result = await call("aggregate", {source, apply_filter: false, group_by: "source", field, limit: 1});
        if (request !== ticket || !panel.isConnected) return;
        const previous = current?.mode === "ramp" && current.field === field ? current : undefined;
        const values = result.groups[0];
        if (!previous && (typeof values?.min !== "number" || typeof values.max !== "number"))
          throw Error("This field has no numeric values in the layer.");
        let minimum = previous?.minimum ?? values.min!;
        let maximum = previous?.maximum ?? values.max!;
        if (minimum === maximum) {
          const padding = Math.max(Math.abs(maximum) * 0.01, 1);
          if (Number.isFinite(maximum + padding)) maximum += padding;
          else minimum -= padding;
        }
        const ramp = Object.entries(ramps).find(([, colors]) =>
          colors.every((color, index) => color === previous?.colors[index]))?.[0];
        content.innerHTML = `<label class="field">Color ramp<select id="symbolize-ramp">
          ${previous && !ramp ? '<option value="saved">Saved ramp</option>' : ""}
          ${Object.keys(ramps).map(name => `<option ${ramp === name ? "selected" : ""}>${name}</option>`).join("")}
          </select></label>
          <div class="modal-grid"><label class="field">Minimum<input id="symbolize-minimum" type="number" step="any" required value="${minimum}"></label>
          <label class="field">Maximum<input id="symbolize-maximum" type="number" step="any" required value="${maximum}"></label></div>
          <label class="field">Shape${shapePicker(previous?.shape ?? "circle")}</label>`;
      }
      ready = true;
      updatePreview();
    } catch (error) {
      if (request !== ticket || !panel.isConnected) return;
      content.textContent = "";
      issue.textContent = (error as Error).message;
    }
  }

  async function renderMode() {
    const request = ++ticket;
    ready = true;
    if (mode.value === "default" || mode.value === "single") {
      options.innerHTML = mode.value === "single"
        ? `<div class="symbol-category"><span>All events</span>${symbolPicker(
          current?.mode === "single" ? current.symbol : marker(categoryColors[0]), "Symbol"
        )}</div>` : "";
      updatePreview();
      return;
    }
    ready = false;
    updatePreview();
    options.textContent = "Reading layer fields…";
    const pending = columnsRequest ??= call("attribute_table", {source, limit: 1, apply_filter: false})
      .then(table => table.columns ?? []);
    let columns: string[];
    try {
      columns = await pending;
    } catch (error) {
      if (columnsRequest === pending) columnsRequest = undefined;
      if (request !== ticket || !panel.isConnected) return;
      options.textContent = "";
      issue.textContent = (error as Error).message;
      return;
    }
    if (request !== ticket || !panel.isConnected) return;
    const fields = columns.filter(field => field.startsWith("attribute:")
      ? fitsStyleKey(field.slice("attribute:".length))
      : mode.value === "categories" ? field === "entity" || field === "category" : numericFields.has(field));
    const previous = current?.mode === mode.value && "field" in current ? current.field : undefined;
    if (previous && !fields.includes(previous)) fields.unshift(previous);
    options.innerHTML = `<label class="field">Field<select id="symbolize-field">${fields.map(field =>
      `<option value="${esc(field)}" ${previous === field ? "selected" : ""}>${esc(fieldName(field))}</option>`).join("")}</select></label>
      <div id="symbolize-field-settings"></div>`;
    if (!previous && mode.value === "ramp" && fields.includes("value")) fieldInput().value = "value";
    fieldInput().addEventListener("change", () => void loadField());
    void loadField();
  }
  mode.addEventListener("change", () => void renderMode());
  options.addEventListener("input", event => {
    if (event.target !== fieldInput()) updatePreview();
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (!ready || applying || submit.disabled) return;
    const style = draft();
    applying = true;
    mode.disabled = true;
    options.inert = true;
    submit.disabled = true;
    void apply(style).then(() => {
      if (panel.isConnected) close();
    }).catch(error => {
      if (!panel.isConnected) return;
      applying = false;
      mode.disabled = false;
      options.inert = false;
      updatePreview();
      issue.textContent = (error as Error).message;
    });
  });
  void renderMode();
}
