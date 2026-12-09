// Pencil doodles: plain strokes run through the #lt-sketch filter (index.html) so they wobble.
import type { CSSProperties } from "react";

type Kind = "panic" | "sleepy" | "lost";

const BOX: Record<Kind, string> = {
  panic: "-22 -22 244 244",
  sleepy: "0 0 140 100",
  lost: "0 0 140 104",
};

/**
 * A small server with a face. "panic": requests flying at it; "sleepy": nothing to do; "lost": a 404.
 * `animated` (panic only) makes the pencil lines boil, the requests jab at the server and the sweat
 * drip; it stays still for people who ask for reduced motion.
 */
export function Doodle({ kind, animated = false }: { kind: Kind; animated?: boolean }) {
  const live = animated && kind === "panic" && !prefersReducedMotion();
  return (
    <svg className={live ? "doodle live" : "doodle"} viewBox={BOX[kind]} aria-hidden="true" focusable="false">
      {live && (
        <defs>
          {/* #lt-sketch with a seed that keeps changing, so the pencil lines redraw a few times a second */}
          <filter id="lt-boil" filterUnits="userSpaceOnUse" x={-30} y={-30} width={260} height={260}>
            <feTurbulence type="fractalNoise" baseFrequency="0.022" numOctaves={1} seed={7} result="noise">
              <animate attributeName="seed" values="7;19;3;12" dur="0.9s" calcMode="discrete" repeatCount="indefinite" />
            </feTurbulence>
            <feDisplacementMap in="SourceGraphic" in2="noise" scale={4} xChannelSelector="R" yChannelSelector="G" />
          </filter>
        </defs>
      )}
      <g filter={live ? "url(#lt-boil)" : "url(#lt-sketch)"} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
        {kind === "panic" && <Panic />}
        {kind === "sleepy" && <Sleepy />}
        {kind === "lost" && <Lost />}
      </g>
      {kind === "panic" && (
        <g fill="currentColor" stroke="none" fontStyle="italic" fontSize={12}>
          <text className="jab" style={JAB.left} x={0} y={112}>GET</text>
          <text className="jab" style={JAB.top} x={106} y={18}>POST</text>
          <text className="jab" style={JAB.right} x={170} y={146}>GET</text>
        </g>
      )}
    </svg>
  );
}

function prefersReducedMotion() {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

// Which way each request arrow jabs (toward the server) and when, within one 2.6s cycle (styles.css .doodle.live .jab).
const jab = (dx: number, dy: number, delay: number) => ({ "--dx": `${dx}px`, "--dy": `${dy}px`, animationDelay: `${delay}s` }) as CSSProperties;
const JAB = {
  topLeft: jab(6, 4, 0),
  right: jab(-7, 0, 0.45),
  top: jab(0, 7, 0.9),
  left: jab(7, 0, 1.35),
  topRight: jab(-6, 4, 1.8),
};

function Panic() {
  return (
    <>
      <path d="M57 64C85 60 118 62 145 61c1 31-1 61 0 89-33 2-61-1-89 1-1-29 2-59 1-87Z" />
      <path d="M68 128l36-1M68 138h26" />
      <circle cx={131} cy={133} r={4} />
      <path d="M74 80l15 5M127 80l-15 5" />
      <circle cx={83} cy={95} r={2.5} fill="currentColor" />
      <circle cx={118} cy={95} r={2.5} fill="currentColor" />
      <path d="M84 113c5-6 10 4 16-2s10 5 16-1" />
      <path d="M57 104c-13-4-21-14-24-26M145 104c13-4 21-14 23-26" />
      <path d="M76 151l-3 21-9 2M125 151l3 21 9 2" />
      <path className="drip" d="M156 64c-4 8-3 14 1 14s5-6-1-14Z" />
      <path className="drip" style={{ animationDelay: "-0.8s" }} d="M44 56c-3 6-2 10 1 10s4-4-1-10Z" />
      <path className="jab" style={JAB.topLeft} d="M8 30l32 22M30 50l10 2-4-10" />
      <path className="jab" style={JAB.top} d="M100 4v40M94 36l6 8 6-8" />
      <path className="jab" style={JAB.topRight} d="M194 26l-30 22M166 38l-2 10h10" />
      <path className="jab" style={JAB.left} d="M4 120l32 2M28 116l8 6-8 6" />
      <path className="jab" style={JAB.right} d="M196 126h-30M174 120l-8 6 8 6" />
    </>
  );
}

function Sleepy() {
  return (
    <>
      <path d="M30 30c22-3 46-1 66-2 1 20 0 38 1 56-23 2-45 0-68 1 1-19-1-37 1-55Z" />
      <path d="M44 52c4 5 9 5 13 0M69 52c4 5 9 5 13 0" />
      <path d="M57 68c4 3 9 3 13 0" />
      <path d="M40 77h18" />
      <circle cx={86} cy={77} r={2.5} />
      <path d="M104 24h9l-9 9h9M117 10h7l-7 7h7M128 0h5l-5 5h5" />
      <path d="M8 92c40-2 82 1 124-1" />
    </>
  );
}

function Lost() {
  return (
    <>
      <path d="M30 38c22-3 46-1 66-2 1 20 0 38 1 56-23 2-45 0-68 1 1-19-1-37 1-55Z" />
      <path d="M44 58c0-6 10-6 10 0 0 5-7 5-7 1M70 58c0-6 10-6 10 0 0 5-7 5-7 1" />
      <path d="M52 78c6-3 14 2 20-2" />
      <path d="M100 18c0-10 16-10 16 0 0 7-8 7-8 15" />
      <circle cx={108} cy={40} r={1.5} fill="currentColor" />
      <path d="M8 100c40-2 82 1 124-1" />
    </>
  );
}
