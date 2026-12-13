interface FilterState<T> {
  filter: T;
  revision: number;
  workspace?: string;
}

interface Intent<T> {
  observed?: FilterState<T>;
  workspace: string | undefined;
  delta: Partial<T>;
}

/** Serial latest-intent writes. Each update rebases only its changed fields on
 * current engine state; CAS prevents overwriting an intervening external write. */
export class FilterIntent<T extends object> {
  private pending: Intent<T> | null = null;
  private applying: Intent<T> | null = null;
  private work: Promise<void> | null = null;
  private resolve: (() => void) | null = null;
  private reject: ((e: unknown) => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private draining = false;
  private progressive = false;
  private failure: unknown;
  private refreshPending = false;
  constructor(
    private read: () => Promise<FilterState<T>>,
    private write: (filter: T, revision: number, workspace?: string) => Promise<{ revision: number } | void>,
    private applied: () => Promise<void>,
    private workspace: () => string | undefined = () => undefined,
  ) {}
  private current(intent: Intent<T> | null) {
    return intent?.workspace === this.workspace() ? intent?.delta : undefined;
  }
  desired(base: T): T {
    return { ...base, ...this.current(this.applying), ...this.current(this.pending) };
  }
  protects(key: keyof T): boolean {
    return (
      !!this.work &&
      (key in (this.current(this.pending) || {}) || key in (this.current(this.applying) || {}))
    );
  }
  enqueue(delta: Partial<T>, delay = 0, progressive = false, observed?: FilterState<T>): Promise<void> {
    this.progressive ||= progressive;
    this.pending = {
      workspace: this.workspace(),
      observed: this.work || delay ? undefined : observed,
      delta: { ...this.current(this.pending), ...delta },
    };
    this.prepare();
    clearTimeout(this.timer);
    if (delay) this.timer = setTimeout(() => this.start(), delay);
    else this.start();
    return this.work!;
  }
  idle(): Promise<void> {
    return (
      this.work ||
      (this.failure ? Promise.reject(this.failure) : Promise.resolve())
    );
  }
  get active() {
    return !!(this.work || this.pending || this.refreshPending);
  }
  flush(): Promise<void> {
    clearTimeout(this.timer);
    if (this.pending || this.refreshPending) this.prepare();
    this.start();
    return this.idle();
  }
  private prepare() {
    if (this.work) return;
    this.failure = undefined;
    this.work = new Promise<void>((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }
  private start() {
    if (this.draining || !this.work) return;
    this.draining = true;
    void this.drain();
  }
  private async drain() {
    // Only carry a successful write into the next edit of this drain. A
    // queued pause can then replace its moving window without a second read.
    let committed: FilterState<T> | undefined;
    try {
      while (this.pending || this.refreshPending) {
        if (!this.pending) {
          await this.applied();
          this.refreshPending = false;
          continue;
        }
        const intent = this.pending;
        this.pending = null;
        this.applying = intent;
        try {
          for (let attempt = 0; ; attempt++) {
            // A just-published snapshot already carries the engine's revision.
            // The same conditional write fences external edits. Rebase on a
            // fresh read after a conflict or when replaying a failed write.
            const observed = intent.observed ?? committed;
            const state: FilterState<T> = observed && observed.workspace === intent.workspace
              ? observed : await this.read();
            committed = undefined;
            intent.observed = undefined;
            if (intent.workspace !== state.workspace) break;
            try {
              const filter = { ...state.filter, ...intent.delta };
              const result = await this.write(filter, state.revision, intent.workspace);
              if (result && Number.isSafeInteger(result.revision))
                committed = { filter, revision: result.revision, workspace: intent.workspace };
              break;
            } catch (e) {
              if (attempt >= 2 || !(e as Error).message?.includes("CONFLICT:"))
                throw e;
            }
          }
        } catch (e) {
          const pending = this.pending as Intent<T> | null;
          if (!pending || pending.workspace === intent.workspace)
            this.pending = { ...intent, delta: { ...intent.delta, ...pending?.delta } };
          throw e;
        }
        this.applying = null;
        this.refreshPending = true;
        // Scrubbing must publish intermediate frames even while newer input arrives.
        // The next write still coalesces all pending deltas into one latest intent.
        if (this.pending && this.progressive) {
          await this.applied();
          this.refreshPending = false;
        }
      }
      this.resolve?.();
    } catch (e) {
      this.failure = e;
      this.reject?.(e);
    } finally {
      this.applying = null;
      this.draining = false;
      this.progressive = false;
      this.work = null;
      this.resolve = null;
      this.reject = null;
    }
  }
}
