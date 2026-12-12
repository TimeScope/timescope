import { call, chooseFile, CommandError } from "./bridge";
import { inspectInput, confirmLargeInputs } from "./file-preflight";
import { runInputJob } from "./input-job";
import type { EngineContracts } from "./contracts";
import { isWorkspacePath, workspaceExtensions } from "./workspace-format";

type OpenResult = Exclude<EngineContracts["open"]["result"], { dry_run: true }>;
type Scope = NonNullable<EngineContracts["export"]["args"]["scope"]>;
function chooseScope(snapshot: EngineContracts["snapshot"]["result"]) {
  const choices: [Scope, number, string, string][] = [
    [
      "all",
      snapshot.count,
      "All",
      "Every event, including hidden layers and rows.",
    ],
    [
      "filtered",
      snapshot.visible,
      "Filtered",
      "Events matching the current filters and time range.",
    ],
    [
      "selected",
      snapshot.selected_count,
      "Selected",
      "Every selected event, including hidden selections.",
    ],
  ];
  const dialog = document.createElement("dialog");
  dialog.id = "export-dialog";
  dialog.className = "workflow-dialog";
  dialog.setAttribute("aria-labelledby", "export-title");
  dialog.innerHTML = `<header><h2 id="export-title">Export events to CSV</h2></header>
    <form method="dialog"><fieldset><legend>Which events should be included?</legend>
    ${choices
      .map(
        ([scope, count, title, hint]) =>
          `<label><input type="radio" name="scope" value="${scope}" ${count ? "" : "disabled"}
        ${scope === "filtered" && count ? "checked" : ""}>
        <span><strong>${title}</strong><span class="description">${hint}</span></span>
        <strong data-count="${scope}">${count.toLocaleString()}</strong></label>`,
      )
      .join("")}</fieldset>
    <footer><button type="button">Cancel</button><button class="primary" value="export" disabled>Choose file…</button></footer></form>`;
  const selected = () =>
    choices.find(
      ([scope, count]) =>
        count && dialog.querySelector(`input[value="${scope}"]:checked`),
    );
  const submit = dialog.querySelector<HTMLButtonElement>(".primary")!;
  const update = () => {
    const choice = selected();
    submit.disabled = !choice;
    submit.textContent = choice
      ? `Export ${choice[1].toLocaleString()} ${choice[1] === 1 ? "event" : "events"}…`
      : "Choose file…";
  };
  dialog.addEventListener("change", update);
  dialog.addEventListener("keydown", (event) => event.stopPropagation());
  dialog.querySelector("button")!.onclick = () => dialog.close();
  update();
  return new Promise<Scope | undefined>((resolve) => {
    dialog.onclose = () => {
      resolve(dialog.returnValue === "export" ? selected()?.[0] : undefined);
      dialog.remove();
    };
    document.body.append(dialog);
    dialog.showModal();
  });
}
interface Host {
  settle: () => Promise<void>;
  guard: (action: string) => Promise<boolean>;
  pause: () => void | Promise<void>;
  importData: (path: string) => Promise<void>;
  importGis: (path: string, format: string) => Promise<void>;
  opened: (path: string, result: OpenResult) => Promise<void>;
  task: <T>(label: string, action: () => Promise<T>) => Promise<T>;
  notice: (message: string) => void;
}
const tabular = ["csv", "tsv", "xlsx", "xls", "xlsb"];
const gis = [
  "shp",
  "gpkg",
  "tif",
  "tiff",
  "geojson",
  "topojson",
  "json",
  "kml",
  "kmz",
  "czml",
  "gpx",
  "gltf",
  "glb",
];

/** File routing and native dialogs. Save serialization lives in WorkspaceController. */
export class WorkspaceFiles {
  constructor(private host: Host) {}
  async open() {
    const path = await chooseFile({
      title: "Open workspace or data",
      filters: [
        {
          name: "TimeScope workspaces and data",
          extensions: [
            ...new Set([...workspaceExtensions, ...tabular, ...gis]),
          ],
        },
        {
          name: "TimeScope workspaces",
          extensions: [...workspaceExtensions, "json"],
        },
        { name: "CSV and Excel", extensions: tabular },
        { name: "GIS data, rasters and 3D assets", extensions: gis },
        { name: "All files", extensions: ["*"] },
      ],
    });
    if (!path) return;
    return this.openPath(path);
  }
  async openPath(path: string) {
    const admission = await inspectInput(path);
    if (admission.allowed === false) {
      this.host.notice(admission.reason || "File exceeds its size limit.");
      return;
    }
    if (!(await confirmLargeInputs([admission]))) return;
    const extension = path.split(".").pop()?.toLowerCase() || "";
    const probe = gis.includes(extension)
      ? await this.host.task("Identifying file…", () =>
          runInputJob("file_probe", { path }, "Identifying file…"),
        )
      : null;
    const workspace = isWorkspacePath(path) || probe?.kind === "workspace";
    await this.host.settle();
    if (
      !(await this.host.guard(
        workspace ? "open another workspace" : "import data",
      ))
    )
      return;
    await this.host.pause();
    if (probe?.kind === "gis") return this.host.importGis(path, probe.format!);
    if (!workspace) return this.host.importData(path);
    await this.host.task("Opening workspace…", async () => {
      const result = await runInputJob("open", { path }, "Opening workspace…");
      await this.host.opened(path, result);
      if (result.missing_resources?.length)
        this.host.notice(result.missing_resources.join("; "));
    });
  }
  async exportEvents() {
    if (document.getElementById("export-dialog")) return;
    await this.host.pause();
    await this.host.settle();
    const snapshot = await call("snapshot", {
      compact: true,
      selection_limit: 0,
    });
    if (document.getElementById("export-dialog")) return;
    if (!snapshot.count) return this.host.notice("No events to export.");
    const scope = await chooseScope(snapshot);
    if (!scope) return;
    const path = await chooseFile({
      save: true,
      title: "Export events to CSV",
      defaultPath: "events.csv",
      filters: [{ name: "CSV", extensions: ["csv"] }],
    });
    if (!path) return;
    try {
      const result = await runInputJob(
        "export",
        {
          path,
          scope,
          expected_revision: snapshot.revision,
          expected_workspace: snapshot.workspace_id,
        },
        "Exporting events…",
      );
      this.host.notice(
        `Exported ${result.exported.toLocaleString()} ${result.exported === 1 ? "event" : "events"}`,
      );
    } catch (error) {
      if (error instanceof CommandError && error.code === "CONFLICT")
        return this.host.notice(
          "The workspace changed. Review the event counts and export again.",
        );
      throw error;
    }
  }
}
