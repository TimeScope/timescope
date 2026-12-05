import type { EngineContracts } from "./contracts";
import {
  bundledPreviewCrops,
  cropDemoPreview,
  streetsPreviewCredit,
} from "./demo-preview-crop";
import { escape as esc } from "./types";

type Demo = EngineContracts["demo_catalog"]["result"]["demos"][number];

function thumbnail(file: string) {
  return `<span class="demo-preview-image"><img src="/demos/${esc(file)}" alt="" width="480" height="300" draggable="false"></span>`;
}

export function mountDemoCarousel(
  dialog: HTMLElement,
  demos: Demo[],
  icon: (name: string) => string,
  open: (demo: Demo) => Promise<void>,
  onError: (error: unknown) => void,
) {
  dialog.classList.add("demo-picker");
  const entries = demos.flatMap((demo) => {
    const [hero] = demo.previews;
    if (!hero) return [];
    const file = `${demo.id}-${hero.key}.jpg`;
    return [{ demo, hero, file, streets: bundledPreviewCrops[file]?.streets }];
  });
  if (!entries.length) {
    dialog.insertAdjacentHTML(
      "beforeend",
      "<p>No demo datasets are available.</p>",
    );
    return;
  }

  dialog.insertAdjacentHTML(
    "beforeend",
    `
    <div class="demo-carousel" role="region" aria-label="Demo datasets" aria-roledescription="carousel">
      <section class="demo-card" role="group" aria-roledescription="slide" aria-labelledby="demo-current-title"></section>
      <div class="demo-rail"${entries.length === 1 ? " hidden" : ""}>
        <button type="button" class="demo-rail-arrow" data-demo-scroll="left" aria-controls="demo-thumbnails" aria-label="Scroll previews left" title="Scroll previews left">${icon("collapse-left")}</button>
        <div class="demo-thumbnails" id="demo-thumbnails" role="group" aria-label="Choose a demo">
          ${entries
            .map(
              ({ demo, file }) => `
            <button type="button" class="demo-thumbnail" data-demo-thumbnail="${esc(demo.id)}" title="${esc(demo.name)}" aria-pressed="false" tabindex="-1">
              <span class="demo-thumbnail-image">${thumbnail(file)}</span>
              <span class="demo-thumbnail-title">${esc(demo.name)}</span>
            </button>
          `,
            )
            .join("")}
        </div>
        <button type="button" class="demo-rail-arrow" data-demo-scroll="right" aria-controls="demo-thumbnails" aria-label="Scroll previews right" title="Scroll previews right">${icon("collapse-right")}</button>
      </div>
      <div class="demo-footer">
        <p class="demo-position" role="status" aria-atomic="true"></p>
        <small class="demo-preview-credit" hidden>Streets previews · ${streetsPreviewCredit}</small>
      </div>
    </div>
  `,
  );
  const carousel = dialog.querySelector<HTMLElement>(".demo-carousel")!;
  const active = carousel.querySelector<HTMLElement>(".demo-card")!;
  const strip = carousel.querySelector<HTMLElement>(".demo-thumbnails")!;
  const thumbnails = [
    ...strip.querySelectorAll<HTMLButtonElement>(".demo-thumbnail"),
  ];
  const position = carousel.querySelector<HTMLElement>(".demo-position")!;
  const credit = carousel.querySelector<HTMLElement>(".demo-preview-credit")!;
  credit.hidden = !entries.some((entry) => entry.streets);
  strip.querySelectorAll<HTMLImageElement>("img").forEach(cropDemoPreview);
  let index = 0;
  let opening = false;
  const wrap = (value: number) => (value + entries.length) % entries.length;

  function render() {
    const wasInSlide = active.contains(document.activeElement);
    const { demo, hero, file } = entries[index];
    active.innerHTML = `
      <h3 class="demo-title" id="demo-current-title">${esc(demo.name)}</h3>
      <button type="button" class="demo-preview" data-demo-id="${esc(demo.id)}" data-demo-preview="${esc(demo.id)}" data-tooltip-disabled aria-label="Open ${esc(demo.name)} in ${esc(hero.label)}">
        ${thumbnail(file)}
        <span class="demo-preview-label">Open in ${esc(hero.label)} ${icon("collapse-right")}</span>
      </button>
      <p class="demo-description">${esc(demo.description)}</p>
      <details><summary>License &amp; source</summary><p>${esc(demo.license)}</p><p class="demo-source">${esc(demo.source_url)}</p></details>
    `;
    position.innerHTML = `<span class="sr-only">${esc(demo.name)}, demo </span>${index + 1} of ${entries.length}`;
    cropDemoPreview(active.querySelector<HTMLImageElement>("img")!);
    thumbnails[index].setAttribute("aria-pressed", "true");
    thumbnails[index].tabIndex = 0;
    const preview = active.querySelector<HTMLButtonElement>(".demo-preview")!;
    preview.addEventListener("click", () => {
      if (opening) return;
      opening = true;
      void open(demo)
        .catch(onError)
        .finally(() => {
          opening = false;
        });
    });
    if (wasInSlide) preview.focus({ preventScroll: true });
  }

  function select(value: number) {
    const selected = wrap(value);
    if (index === selected) return;
    const wasInStrip = strip.contains(document.activeElement);
    thumbnails[index].setAttribute("aria-pressed", "false");
    thumbnails[index].tabIndex = -1;
    index = selected;
    render();
    const thumbnail = thumbnails[index];
    if (wasInStrip) thumbnail.focus({ preventScroll: true });
    const { left, right } = thumbnail.getBoundingClientRect();
    const bounds = strip.getBoundingClientRect();
    if (left < bounds.left + 4) strip.scrollLeft += left - bounds.left - 4;
    if (right > bounds.right - 4) strip.scrollLeft += right - bounds.right + 4;
  }

  if (thumbnails.length > 1) {
    const left = carousel.querySelector<HTMLButtonElement>(
      '[data-demo-scroll="left"]',
    )!;
    const right = carousel.querySelector<HTMLButtonElement>(
      '[data-demo-scroll="right"]',
    )!;
    const updateArrows = () => {
      const canScrollLeft = strip.scrollLeft > 1;
      const canScrollRight =
        strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1;
      left.setAttribute("aria-disabled", String(!canScrollLeft));
      right.setAttribute("aria-disabled", String(!canScrollRight));
    };
    const scrollPreviews = (direction: number, button: HTMLButtonElement) => {
      if (button.getAttribute("aria-disabled") === "true") return;
      const step = thumbnails[1].offsetLeft - thumbnails[0].offsetLeft;
      const page = Math.max(1, Math.floor(strip.clientWidth / step));
      strip.scrollBy(direction * page * step, 0);
    };
    left.addEventListener("click", () => scrollPreviews(-1, left));
    right.addEventListener("click", () => scrollPreviews(1, right));
    strip.addEventListener("scroll", updateArrows, { passive: true });
    const observer = new ResizeObserver(() => {
      if (strip.isConnected) updateArrows();
      else observer.disconnect();
    });
    observer.observe(strip);
    updateArrows();
  }

  thumbnails.forEach((button, i) => {
    button.addEventListener("click", () => select(i));
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
      return;
    const selection = document.getSelection();
    if (selection && !selection.isCollapsed) return;
    const target = {
      ArrowLeft: index - 1,
      ArrowRight: index + 1,
      Home: 0,
      End: entries.length - 1,
    };
    const key = event.key as keyof typeof target;
    if (!Object.hasOwn(target, key)) return;
    event.preventDefault();
    event.stopPropagation();
    select(target[key]);
  });
  render();
}
