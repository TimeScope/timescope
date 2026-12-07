import { native } from "./bridge";
import type { AttributeTables, AttributeTableState } from "./attribute-tables";

type Message =
  | { kind: "ready"; mapBackdrop: boolean }
  | { kind: "state"; state: AttributeTableState }
  | { kind: "map-backdrop"; enabled: boolean }
  | { kind: "map-frame"; image: string }
  | { kind: "refresh" }
  | { kind: "dock" };
/** Fixed local table surface; records and selection remain in the shared engine. */
export async function tableChannel(
  main: boolean,
  receive: (message: Message) => void,
) {
  if (native) {
    const { listen, emitTo } = await import("@tauri-apps/api/event");
    const unlisten = await listen<Message>(
      main ? "table-main" : "table-child",
      (event) => receive(event.payload),
    );
    return {
      send: (message: Message) =>
        emitTo(
          main ? "attribute-tables" : "main",
          main ? "table-child" : "table-main",
          message,
        ),
      dispose: unlisten,
    };
  }
  const channel = new BroadcastChannel("chronoscope-attribute-tables");
  channel.onmessage = (event) => {
    if (event.data?.main !== main) receive(event.data.message);
  };
  return {
    send: (message: Message) => channel.postMessage({ main, message }),
    dispose: () => channel.close(),
  };
}
export class TableWindowHost {
  detached = false;
  private popup: Window | null = null;
  private childReady = false;
  private mapBackdrop = false;
  private stopBackdrop?: () => void;
  private applying = false;
  private lastSent = "";
  private queue = Promise.resolve();
  private channel = tableChannel(true, (message) => {
    this.queue = this.queue
      .then(async () => {
        if (message.kind === "ready") {
          this.stopMapBackdrop();
          this.childReady = true;
          this.mapBackdrop = message.mapBackdrop;
          this.lastSent = "";
          this.publish();
          this.syncMapBackdrop();
        } else if (message.kind === "map-backdrop") {
          this.mapBackdrop = message.enabled;
          this.syncMapBackdrop();
        } else if (message.kind === "state" && this.detached) {
          this.applying = true;
          try {
            if (!(await this.tables.receive(message.state))) return;
            // Acknowledge the detached viewport without echoing it on playback refreshes.
            this.lastSent = JSON.stringify(this.tables.capture());
            if (!message.state.open) await this.dock();
          } finally {
            this.applying = false;
          }
        } else if (message.kind === "refresh") await this.changed();
        else if (message.kind === "dock") await this.dock();
      })
      .catch(this.error);
  });
  constructor(
    private tables: AttributeTables,
    private changed: () => Promise<void>,
    private error: (error: unknown) => void,
    private streamMapBackdrop: (send: (image: string) => Promise<void>) => () => void,
  ) {
    if (native) {
      void import("@tauri-apps/api/event")
        .then(({ listen }) =>
          listen(
            "table-window-docked",
            () => void this.returnToWorkspace().catch(error),
          ),
        )
        .catch(error);
    } else {
      const timer = setInterval(() => {
        if (this.detached && this.popup?.closed)
          void this.returnToWorkspace().catch(error);
      }, 300);
      window.addEventListener("pagehide", () => {
        clearInterval(timer);
        this.popup?.close();
      });
    }
  }
  private stopMapBackdrop() {
    this.stopBackdrop?.();
    this.stopBackdrop = undefined;
  }
  private syncMapBackdrop() {
    if (!this.detached || !this.childReady || !this.mapBackdrop) {
      this.stopMapBackdrop();
    } else if (!this.stopBackdrop) {
      this.stopBackdrop = this.streamMapBackdrop(async (image) => {
        const channel = await this.channel;
        await channel.send({ kind: "map-frame", image });
      });
    }
  }
  publish() {
    if (!this.detached || !this.childReady || this.applying) return;
    const state = this.tables.capture();
    const serialized = JSON.stringify(state);
    if (serialized === this.lastSent) return;
    this.lastSent = serialized;
    void this.channel
      .then((channel) => channel.send({ kind: "state", state }))
      .catch(this.error);
  }
  async focus() {
    if (!this.detached) return;
    if (native) {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("table_window", { action: "focus" });
    } else this.popup?.focus();
  }
  async open() {
    if (this.detached) return this.focus();
    this.childReady = false;
    // Open browser popups before awaiting IPC so the user gesture is retained.
    if (!native) {
      this.popup = window.open(
        "tables.html",
        "chronoscope-attributes",
        "popup,width=1100,height=600,resizable=yes,scrollbars=yes",
      );
      if (!this.popup)
        throw Error(
          "Allow this app's attribute window in your browser, then try Detach again.",
        );
    } else {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("table_window", { action: "open" });
    }
    this.detached = true;
    this.lastSent = "";
    this.publish();
    this.syncMapBackdrop();
    await this.changed();
  }
  private async returnToWorkspace() {
    if (!this.detached) return;
    this.detached = false;
    this.childReady = false;
    this.stopMapBackdrop();
    this.popup = null;
    await this.changed();
  }
  private async dock() {
    if (native) {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("table_window", { action: "dock" });
    } else this.popup?.close();
    await this.returnToWorkspace();
  }
}
