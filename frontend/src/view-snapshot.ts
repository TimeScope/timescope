import type { EngineContracts } from "./contracts";
import type { Bounds, GeometryFeature, Point } from "./types";
import type { DisplayOptions, DisplayPacket } from "./display-options";
import type { MeasurementStyle } from "./measurement-style";

/** Renderer-neutral envelope; the original Engine model is never rewritten. */
export type SnapshotArgs = EngineContracts["view_snapshot_v1"]["args"];
export type SnapshotModel = EngineContracts["view_snapshot_v1"]["result"];
export interface SnapshotRequestIntent {
  readonly ui_request_id: string;
  readonly lane: "refresh" | "viewport" | "metadata-reconcile";
  readonly refresh_generation: number;
  readonly viewport_generation: number;
  readonly mode: string;
  readonly expected_workspace?: string;
  readonly expected_revision?: number;
}
interface SnapshotScope {
  readonly workspace_id: string;
  readonly revision: number;
}
interface RenderRequest {
  readonly display_level: number;
  readonly resource_max_points: number;
  readonly resource_max_vertices: number;
}

/** Owns refresh and viewport generations and the scene refresh barrier. A new
 * refresh invalidates both lanes; moving the camera invalidates only viewport
 * work. Workspace and revision fence scoped reads even before a refresh starts. */
export class SnapshotRequests {
  private sequence = 0;
  private refreshGeneration = 0;
  private viewportGeneration = 0;
  private pending = new Set<Promise<unknown>>();
  private rendered?: SnapshotScope & RenderRequest & { intent: SnapshotRequestIntent };

  get generation() {
    return this.refreshGeneration;
  }

  beginRefresh(mode: string): SnapshotRequestIntent {
    this.refreshGeneration++;
    this.viewportGeneration++;
    return this.intent("refresh", mode);
  }

  beginViewport(
    lane: "viewport" | "metadata-reconcile",
    mode: string,
    scope: SnapshotScope,
  ): SnapshotRequestIntent {
    this.viewportGeneration++;
    return this.intent(lane, mode, scope);
  }

  accepts(intent: SnapshotRequestIntent, scope?: SnapshotScope): boolean {
    return intent.refresh_generation === this.refreshGeneration &&
      (intent.lane === "refresh" ||
        (intent.viewport_generation === this.viewportGeneration &&
          intent.expected_workspace === scope?.workspace_id &&
          intent.expected_revision === scope?.revision));
  }

  /** Only accepted, uncropped publications can replace Play's initial read.
   * An intervening failed or canceled request invalidates both kinds of proof.
   * Copy the revision because a camera acknowledgement can mutate the UI model. */
  markRendered(intent: SnapshotRequestIntent, scope: SnapshotScope, request: RenderRequest) {
    if (!this.accepts(intent, scope) || intent.viewport_generation !== this.viewportGeneration) return;
    if (intent.lane !== "refresh" &&
        (this.rendered?.intent.refresh_generation !== intent.refresh_generation ||
         this.rendered.revision !== scope.revision || this.rendered.workspace_id !== scope.workspace_id))
      return;
    this.rendered = { intent, workspace_id: scope.workspace_id, revision: scope.revision, ...request };
  }

  renderedIntent(scope: SnapshotScope, mode: string, request: RenderRequest) {
    const r = this.rendered;
    if (r && r.intent.mode === mode && r.intent.refresh_generation === this.refreshGeneration &&
        r.intent.viewport_generation === this.viewportGeneration &&
        r.workspace_id === scope.workspace_id && r.revision === scope.revision &&
        r.display_level === request.display_level &&
        r.resource_max_points === request.resource_max_points &&
        r.resource_max_vertices === request.resource_max_vertices)
      return r.intent;
    return undefined;
  }

  track<T>(work: Promise<T>): Promise<T> {
    this.pending.add(work);
    const released = () => { this.pending.delete(work); };
    void work.then(released, released);
    return work;
  }

  currentWork() {
    return Promise.allSettled([...this.pending]);
  }

  async idle() {
    while (this.pending.size) await this.currentWork();
  }

  private intent(
    lane: SnapshotRequestIntent["lane"],
    mode: string,
    scope?: SnapshotScope,
  ): SnapshotRequestIntent {
    return Object.freeze({
      ui_request_id: String(++this.sequence),
      lane,
      refresh_generation: this.refreshGeneration,
      viewport_generation: this.viewportGeneration,
      mode,
      ...(scope && {
        expected_workspace: scope.workspace_id,
        expected_revision: scope.revision,
      }),
    });
  }
}

export interface SnapshotData {
  readonly points: readonly Point[];
  readonly names: readonly string[];
  readonly studyBounds: Readonly<Bounds>;
  readonly timeBounds: readonly [number, number];
  readonly geometries: readonly GeometryFeature[];
}

/** Preserve packet entity indices and append names used only by geometries. */
export function buildSnapshotData(
  points: Point[],
  entities: readonly string[],
  geometries: readonly GeometryFeature[],
  studyBounds: Readonly<Bounds>,
  timeBounds: readonly [number, number],
): SnapshotData {
  const names = [...entities];
  const known = new Set(names);
  for (const { entity } of geometries) {
    if (!known.has(entity)) {
      known.add(entity);
      names.push(entity);
    }
  }
  return Object.freeze({
    points: Object.freeze(points),
    names: Object.freeze(names),
    studyBounds: Object.freeze([...studyBounds] as Bounds),
    timeBounds: Object.freeze([...timeBounds] as [number, number]),
    geometries: Object.freeze([...geometries]),
  });
}

/** Complete candidate-owned renderer input. Native implementations stage these
 * plain values together, without ordinary source/style setters publishing early. */
export interface SnapshotApplication {
  readonly data: SnapshotData | null;
  readonly measurement: MeasurementStyle | null;
  readonly display: DisplayOptions;
  readonly displayPacket: DisplayPacket | null;
  readonly globeTime: boolean;
  readonly globeAltitude?: boolean;
  readonly timeAltitude?: boolean;
  readonly globeTimeScale: number;
  readonly timeHeight: number;
  readonly theme: string;
  readonly selection: readonly string[];
  readonly rebuild: boolean;
  readonly focus: number;
  readonly awaitEffects: boolean;
}
export type SnapshotPublication =
  | { readonly kind: "accepted"; readonly dataChanged: boolean }
  | { readonly kind: "stale" }
  | { readonly kind: "needs-representation" };
