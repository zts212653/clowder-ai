interface TickerOptions {
  clock?: Pick<Window, "setInterval" | "clearInterval">;
  document?: Pick<Document, "hidden" | "addEventListener" | "removeEventListener">;
  matchMedia?: Window["matchMedia"];
}

type Indicator = Pick<SVGSVGElement, "isConnected"> & { style: Pick<CSSStyleDeclaration, "transform"> };

type Painter = (step: number, active: boolean) => void;

export function createWorkingTicker(opts: TickerOptions = {}) {
  const clock = opts.clock ?? window;
  const doc = opts.document ?? document;
  const motion = (opts.matchMedia ?? window.matchMedia.bind(window))("(prefers-reduced-motion: reduce)");
  const nodes = new Map<Indicator, Painter>();
  let timer: number | undefined;
  let step = 0;

  function paint(draw: Painter, node: Indicator) {
    if (node.isConnected) draw(step, timer !== undefined);
  }

  function sync() {
    if (!nodes.size || doc.hidden || motion.matches) {
      if (timer !== undefined) clock.clearInterval(timer);
      timer = undefined;
      step = 0;
    } else if (timer === undefined) {
      timer = clock.setInterval(() => {
        step = (step + 1) % 6;
        nodes.forEach(paint);
      }, 150);
    }
    nodes.forEach(paint);
  }

  return (node: Indicator, draw?: Painter) => {
    const render: Painter = draw ?? (phase => {
      node.style.transform = `rotate(${phase * 60}deg)`;
    });
    nodes.set(node, render);
    if (nodes.size === 1) {
      doc.addEventListener("visibilitychange", sync);
      if (motion.addEventListener) motion.addEventListener("change", sync);
      else motion.addListener(sync);
      sync();
    } else {
      paint(render, node);
    }
    return () => {
      nodes.delete(node);
      if (draw) draw(0, false);
      else node.style.transform = "";
      if (nodes.size) return;
      sync();
      doc.removeEventListener("visibilitychange", sync);
      if (motion.removeEventListener) motion.removeEventListener("change", sync);
      else motion.removeListener(sync);
    };
  };
}

let subscribe: ReturnType<typeof createWorkingTicker> | undefined;

export function subscribeWorkingTicker(el: Indicator, draw?: Painter) {
  subscribe ??= createWorkingTicker();
  return subscribe(el, draw);
}

export function progressPainter(el: Pick<HTMLElement, "style">): Painter {
  return (step, active) => {
    el.style.marginInline = active ? "0" : "";
    // The fill is 36% wide. Moving 64 / 36 of its width reaches the far edge.
    const offset = Math.min(step, 6 - step) / 3 * (64 / 36) * 100;
    el.style.transform = active ? `translateX(${offset}%)` : "";
  };
}

export function dotsPainter(children: ArrayLike<Element>): Painter {
  const dots = Array.from(children).filter((child): child is HTMLElement => child.tagName === "I");
  return (step, active) => {
    const current = Math.floor(step / 2);
    dots.forEach((dot, index) => {
      dot.style.opacity = active ? ["1", "0.45", "0.72"][(index + 3 - current) % 3] : "";
    });
  };
}
