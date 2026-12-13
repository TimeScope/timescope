/** Keep the engine's evidence counts separate from the animation clock. */
export class TimeHistogram {
  private readonly cursor: HTMLElement;
  private bars: { element: HTMLElement; count: number; selected: boolean }[] = [];
  private maximum = 0;
  private start = 0;
  private end = 1;

  constructor(private readonly root: HTMLElement) {
    this.cursor = root.ownerDocument.createElement("div");
    this.cursor.className = "cursor";
    root.append(this.cursor);
  }

  setData(counts: readonly number[], selected: readonly number[]) {
    if (this.bars.length !== counts.length) {
      this.bars = counts.map((_, i) => {
        const element = this.root.ownerDocument.createElement("div");
        element.dataset.bin = String(i);
        element.className = "bar";
        const t = i / counts.length;
        element.classList.toggle("dim", t < this.start || t > this.end);
        return { element, count: -1, selected: false };
      });
      this.root.replaceChildren(...this.bars.map(bar => bar.element), this.cursor);
    }
    const maximum = Math.max(1, ...counts);
    for (let i = 0; i < counts.length; i++) {
      const bar = this.bars[i], count = counts[i];
      if (bar.count !== count || this.maximum !== maximum)
        bar.element.style.width = `${Math.max((count / maximum) * 100, 2)}%`;
      if (bar.count !== count) {
        const text = `${count} events`;
        bar.element.dataset.tooltip = text;
        bar.element.setAttribute("aria-description", text);
        bar.count = count;
      }
      if (bar.selected !== !!selected[i]) {
        bar.selected = !!selected[i];
        bar.element.classList.toggle("selected", bar.selected);
      }
    }
    this.maximum = maximum;
  }

  setWindow(start: number, end: number, focus: number) {
    this.cursor.style.top = `${focus * 100}%`;
    if (start === this.start && end === this.end) return;
    // Most frames move less than one bin. Touch the DOM only at crossed edges.
    for (let i = 0; i < this.bars.length; i++) {
      const t = i / this.bars.length;
      const dim = t < start || t > end;
      if (dim !== (t < this.start || t > this.end))
        this.bars[i].element.classList.toggle("dim", dim);
    }
    this.start = start;
    this.end = end;
  }
}
