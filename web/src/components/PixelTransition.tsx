import { useEffect, useLayoutEffect, useRef } from "react";
import { useLocation, type DataRouter } from "react-router";

const CELL = 32; // size of one "pixel" block, in CSS px
const SWEEP = 380; // ms for the clearing edge to cross the screen, left to right
const JITTER = 140; // ms of random spread per block, so the edge is ragged instead of a straight line
const SPARK = 45; // ms a block flashes ink just before it clears (kept short: the flashes bunch up at the edge)

type Ghost = { node: HTMLElement; background: string };
let pending: Ghost | null = null; // copy of the page that is about to be replaced
let stopWipe: (() => void) | null = null; // set while a wipe is on screen

/**
 * Call once with the app's router. The router tells its subscribers about a new location before
 * React swaps the page (React renders it later, in a transition), so the outgoing page is still
 * in the DOM here and can be copied.
 */
export function captureOutgoingPages(router: DataRouter) {
  let last = router.state.location.pathname;
  return router.subscribe((state) => {
    const next = state.location.pathname;
    if (next === last) return;
    last = next;
    // Mid-wipe, let the current wipe finish over whatever page comes next.
    pending = stopWipe ? null : snapshot();
  });
}

/**
 * On every page change the old page breaks into big pixels that clear from left to right,
 * each flashing ink just before it goes, revealing the new page underneath. Runs before paint
 * (layout effect), so the new page never shows uncovered first. Skipped for reduced motion.
 */
export function PixelTransition() {
  const { pathname } = useLocation();
  const ref = useRef<HTMLCanvasElement>(null);
  const prev = useRef(pathname);

  useLayoutEffect(() => {
    if (prev.current === pathname) return; // first render (and StrictMode's re-run): no transition
    prev.current = pathname;
    const ghost = pending;
    pending = null;
    if (ghost && ref.current && !stopWipe) stopWipe = wipe(ghost, ref.current);
  }, [pathname]);

  useEffect(
    () => () => {
      stopWipe?.();
    },
    [],
  );

  return <canvas ref={ref} className="pixel-wipe" aria-hidden="true" />;
}

/** A frozen copy of the current page, positioned to match what is on screen right now. */
function snapshot(): Ghost | null {
  const root = document.getElementById("root");
  if (!root || matchMedia("(prefers-reduced-motion: reduce)").matches) return null;
  const node = root.cloneNode(true) as HTMLElement;
  continueAnimations(root, node); // before any removal, so child positions still line up
  node.removeAttribute("id");
  node.querySelectorAll(".pixel-wipe").forEach((n) => n.remove());
  node.inert = true;
  Object.assign(node.style, {
    position: "absolute",
    left: `${-window.scrollX}px`,
    top: `${-window.scrollY}px`,
    width: `${root.offsetWidth}px`,
  });
  return { node, background: getComputedStyle(document.body).backgroundColor };
}

/** A clone starts its CSS animations from zero; pick each one up where the original is (e.g. the marquee). */
function continueAnimations(from: HTMLElement, to: HTMLElement) {
  for (const anim of from.getAnimations({ subtree: true })) {
    const effect = anim.effect as KeyframeEffect | null;
    if (!(anim instanceof CSSAnimation) || !effect?.target || effect.pseudoElement || anim.currentTime == null) continue;
    let twin: Node | null = to;
    for (const i of pathTo(from, effect.target)) twin = twin?.childNodes[i] ?? null;
    if (twin instanceof HTMLElement || twin instanceof SVGElement) twin.style.animationDelay = `${-Number(anim.currentTime)}ms`;
  }
}

function pathTo(root: Node, node: Node): number[] {
  const path: number[] = [];
  for (let n = node; n !== root && n.parentNode; n = n.parentNode) path.unshift([...n.parentNode.childNodes].indexOf(n as ChildNode));
  return path;
}

/** Shows the ghost over the new page and clears it block by block. Returns a function that stops it early. */
function wipe(ghost: Ghost, canvas: HTMLCanvasElement): () => void {
  const layer = document.createElement("div");
  layer.className = "pixel-ghost";
  layer.setAttribute("aria-hidden", "true");
  layer.style.background = ghost.background;
  layer.append(ghost.node);
  document.body.append(layer);

  // The canvas sits above the ghost and only draws the ink flashes.
  canvas.style.display = "block";
  const w = canvas.clientWidth, h = canvas.clientHeight, dpr = window.devicePixelRatio || 1;
  canvas.width = Math.ceil(w * dpr);
  canvas.height = Math.ceil(h * dpr);
  const ctx = canvas.getContext("2d");
  ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (ctx) ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--ink").trim() || "#000";

  const cols = Math.ceil(w / CELL), rows = Math.ceil(h / CELL);
  const cells = Array.from({ length: cols * rows }, (_, i) => {
    const col = i % cols;
    return { i, col, row: Math.floor(i / cols), t: (col / Math.max(cols - 1, 1)) * SWEEP + Math.random() * JITTER };
  });
  cells.sort((a, b) => a.t - b.t);
  const gone = new Uint8Array(cols * rows);

  // Clip the ghost to the blocks that are still there, merging each row's neighbours into one rectangle.
  const clip = () => {
    let d = "";
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (gone[r * cols + c]) continue;
        const start = c;
        while (c + 1 < cols && !gone[r * cols + c + 1]) c++;
        const run = (c - start + 1) * CELL;
        d += `M${start * CELL} ${r * CELL}h${run}v${CELL}h${-run}z`;
      }
    }
    layer.style.clipPath = `path("${d}")`;
  };

  let sparked = 0, cleared = 0, raf = 0;
  const stop = () => {
    cancelAnimationFrame(raf);
    layer.remove();
    canvas.style.display = "none";
    if (stopWipe === stop) stopWipe = null;
  };
  const start = performance.now();
  const frame = (now: number) => {
    const t = now - start;
    while (sparked < cells.length && cells[sparked]!.t - SPARK <= t) {
      const c = cells[sparked++]!;
      ctx?.fillRect(c.col * CELL, c.row * CELL, CELL, CELL);
    }
    const before = cleared;
    while (cleared < cells.length && cells[cleared]!.t <= t) {
      const c = cells[cleared++]!;
      gone[c.i] = 1;
      ctx?.clearRect(c.col * CELL, c.row * CELL, CELL, CELL);
    }
    if (cleared === cells.length) return stop();
    if (cleared > before) clip();
    raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);
  return stop;
}
