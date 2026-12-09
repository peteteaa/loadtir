import { useEffect, useState } from "react";

// A pretend live request-rate meter for the landing page: a stepped bar chart that scrolls left
// like a load test running over and over. Ramp up, hold with jitter, a spike past the limit line
// (bars and number go red), cool down, a short idle, repeat. Purely decorative.

const BARS = 14;
const MAX = 500;
const LIMIT = 450;
const TICK_MS = 280;
const CYCLE = 44; // ticks per pretend run
const W = BARS * 10;
const H = 52;
const BASE = 50; // y of the axis

/** The pretend rate at tick t (any integer, wraps every CYCLE ticks). */
function rateAt(t: number, rand: () => number): number {
  const c = ((t % CYCLE) + CYCLE) % CYCLE;
  const jitter = (rand() - 0.5) * 50;
  let r: number;
  if (c < 12) r = (c / 12) * 400 + jitter * 0.4; // ramp up
  else if (c < 26) r = 400 + jitter; // hold
  else if (c < 31) r = 465 + rand() * 35; // spike past the limit
  else if (c < 39) r = 400 * (1 - (c - 31) / 8) + jitter * 0.3; // cool down
  else r = 0; // idle between runs
  return Math.max(0, Math.min(MAX, Math.round(r)));
}

function reducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

// Start mid-hold so the first frame already looks like traffic. A seeded jitter makes the first
// frame (and the still frame under reduced motion) the same on every load.
const START = 22;
function seeded(seed: number): () => number {
  let x = seed;
  return () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);
}
const initial = () => {
  const rand = seeded(7);
  return Array.from({ length: BARS }, (_, i) => rateAt(START - BARS + 1 + i, rand));
};

export function RpsMeter() {
  const [hist, setHist] = useState<number[]>(initial);
  useEffect(() => {
    if (reducedMotion()) return; // a still frame
    let t = START;
    const id = window.setInterval(() => {
      t += 1;
      setHist((h) => [...h.slice(1), rateAt(t, Math.random)]);
    }, TICK_MS);
    return () => window.clearInterval(id);
  }, []);

  const cur = hist[hist.length - 1] ?? 0;
  const hot = cur > LIMIT;
  const y = (v: number) => BASE - (v / MAX) * (BASE - 2);
  return (
    <div className={hot ? "rps-meter hot" : "rps-meter"}>
      <div className="rps-num">
        <b>{String(cur).padStart(3, "0")}</b>
        <small>req/s</small>
      </div>
      <svg className="rps-bars" viewBox={`0 0 ${W} ${H}`}>
        <line className="limit" x1={0} x2={W} y1={y(LIMIT)} y2={y(LIMIT)} />
        <g filter="url(#lt-sketch)">
          {hist.map((v, i) => {
            const over = v > LIMIT;
            const top = Math.min(y(v), BASE - 1);
            return (
              <rect
                key={i}
                className={over ? "bar over" : "bar"}
                x={i * 10 + 1.5}
                y={top}
                width={7}
                height={BASE - top}
                fill={over ? "url(#lt-hatch-bad)" : "url(#lt-hatch)"}
              />
            );
          })}
          <line className="axis" x1={0} x2={W} y1={BASE + 0.5} y2={BASE + 0.5} />
        </g>
      </svg>
    </div>
  );
}
