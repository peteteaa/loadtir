import type { StepResultDto } from "@lt/shared/api";
import type { Plan } from "@lt/shared/plan";
import { labelStride, logFraction, niceTicks, rpsSeries, scaleLinear, ticks } from "../lib/chart";
import { bucketLabel, formatCompact, formatDuration, formatMs, truncate } from "../lib/format";
import { useWidth } from "../lib/useWidth";

const TICK = 11;
const TITLE = 12;
const CHAR = 6.2; // approx glyph width at 11px

export function RpsChart({ plan }: { plan: Pick<Plan, "load"> }) {
  const [ref, W] = useWidth();
  const H = 220, L = 44, R = 14, T = 18, B = 42;
  const pts = rpsSeries(plan);
  const tMax = pts[pts.length - 1]!.t;
  const peak = Math.max(...pts.map((p) => p.rps));
  const yt = niceTicks(peak, 4);
  const x = scaleLinear([0, tMax], [L, W - R]);
  const y = scaleLinear([0, yt.max], [H - B, T]);
  const line = pts.map((p) => `${x(p.t)},${y(p.rps)}`).join(" ");
  const area = `${x(0)},${y(0)} ${line} ${x(tMax)},${y(0)}`;
  return (
    <div ref={ref} className="chart-box">
      <svg className="chart" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Target requests per second over ${formatDuration(tMax)}, peaking at ${peak}`}>
        {yt.ticks.map((v) => (
          <g key={v}>
            <line className="grid" x1={L} x2={W - R} y1={y(v)} y2={y(v)} />
            <text fontSize={TICK} x={L - 6} y={y(v) + 4} textAnchor="end">{formatCompact(v)}</text>
          </g>
        ))}
        <line className="axis" x1={L} x2={W - R} y1={H - B} y2={H - B} />
        {ticks(tMax, W < 420 ? 2 : 4).map((v, i, a) => (
          <text key={v} fontSize={TICK} x={x(v)} y={H - B + 15} textAnchor={i === 0 ? "start" : i === a.length - 1 ? "end" : "middle"}>{formatDuration(v)}</text>
        ))}
        <text fontSize={TITLE} x={(L + W - R) / 2} y={H - 5} textAnchor="middle">Time since start</text>
        <text fontSize={TITLE} x={12} y={(T + H - B) / 2} textAnchor="middle" transform={`rotate(-90 12 ${(T + H - B) / 2})`}>Target rps</text>
        <polygon points={area} style={{ fill: "var(--c1)", opacity: 0.15 }} />
        <polyline points={line} fill="none" strokeWidth={2.5} style={{ stroke: "var(--c1)" }} />
        {pts.map((p, i) => (
          <g key={i}>
            <circle cx={x(p.t)} cy={y(p.rps)} r={3.5} style={{ fill: "var(--c1)" }} />
            <text className="val" fontSize={TICK} x={x(p.t)} y={y(p.rps) - 8} textAnchor={i === 0 ? "start" : i === pts.length - 1 ? "end" : "middle"}>{p.rps}</text>
          </g>
        ))}
      </svg>
    </div>
  );
}

const SERIES = [
  { key: "p50Ms", label: "p50", color: "var(--c1)" },
  { key: "p95Ms", label: "p95", color: "var(--c2)" },
  { key: "p99Ms", label: "p99", color: "var(--c3)" },
] as const;

/** Grouped horizontal bars of p50/p95/p99 per step, log-scaled x axis. */
export function PercentileChart({ steps }: { steps: StepResultDto[] }) {
  const [ref, W] = useWidth();
  const L = 8, R = 84, T = 6, barH = 14, gap = 4, groupGap = 18, labelH = 18, axisH = 44;
  const groupH = labelH + SERIES.length * (barH + gap);
  const H = T + steps.length * (groupH + groupGap) - groupGap + axisH;
  const x = scaleLinear([0, 1], [L, W - R]);
  const axisTicks = W < 420 ? [1, 100, 10000] : [1, 10, 100, 1000, 10000];
  const plotBottom = H - axisH + 6;
  const maxChars = Math.floor((W - L * 2) / 7);
  return (
    <div ref={ref} className="chart-box">
      <div className="legend">
        {SERIES.map((s) => (
          <span key={s.key}><i style={{ background: s.color }} />{s.label}</span>
        ))}
      </div>
      <svg className="chart" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Latency percentiles per step">
        {axisTicks.map((v) => (
          <g key={v}>
            <line className="grid" x1={x(logFraction(v))} x2={x(logFraction(v))} y1={T} y2={plotBottom} />
            <text fontSize={TICK} x={x(logFraction(v))} y={plotBottom + 14} textAnchor={v === 1 ? "start" : "middle"}>{v >= 1000 ? `${v / 1000} s` : `${v} ms`}</text>
          </g>
        ))}
        <text fontSize={TITLE} x={(L + W - R) / 2} y={H - 4} textAnchor="middle">Latency (log scale)</text>
        {steps.map((st, gi) => {
          const y0 = T + gi * (groupH + groupGap);
          return (
            <g key={st.stepId}>
              <text className="val" fontSize={TITLE} x={L} y={y0 + 12} style={{ fontWeight: 600 }}>{truncate(st.label, maxChars)}</text>
              {SERIES.map((s, si) => {
                const v = st[s.key];
                const by = y0 + labelH + si * (barH + gap);
                const w = v === null ? 0 : Math.max(2, x(logFraction(v)) - L);
                return (
                  <g key={s.key}>
                    <rect x={L} y={by} width={w} height={barH} rx={2} style={{ fill: s.color }} />
                    <text className="val" fontSize={TICK} x={L + w + 5} y={by + barH - 3}>{s.label} {formatMs(v)}</text>
                  </g>
                );
              })}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/** Latency distribution of one step: request count per bucket. */
export function Histogram({ step, boundsMs }: { step: StepResultDto; boundsMs: number[] }) {
  const [ref, W] = useWidth();
  const H = 200, L = 44, R = 8, T = 16, B = 46;
  const n = step.buckets.length;
  const yt = niceTicks(Math.max(...step.buckets, 1), 4);
  const y = scaleLinear([0, yt.max], [H - B, T]);
  const slot = (W - L - R) / n;
  const labels = step.buckets.map((_, i) => bucketLabel(boundsMs, i));
  const stride = labelStride(slot, Math.max(...labels.map((l) => l.length)) * CHAR + 4);
  return (
    <div ref={ref} className="chart-box">
      <svg className="chart" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Latency distribution for ${step.label}`}>
        {yt.ticks.map((v) => (
          <g key={v}>
            <line className="grid" x1={L} x2={W - R} y1={y(v)} y2={y(v)} />
            <text fontSize={TICK} x={L - 6} y={y(v) + 4} textAnchor="end">{formatCompact(v)}</text>
          </g>
        ))}
        <line className="axis" x1={L} x2={W - R} y1={H - B} y2={H - B} />
        {step.buckets.map((c, i) => {
          const cx = L + slot * i + slot / 2;
          const over = i >= boundsMs.length;
          const vl = formatCompact(c);
          return (
            <g key={i}>
              <rect x={L + slot * i + 1} y={y(c)} width={Math.max(1, slot - 2)} height={H - B - y(c)} rx={1.5} style={{ fill: over ? "var(--c3)" : "var(--c1)" }} />
              {c > 0 && vl.length * CHAR <= slot && <text className="val" fontSize={TICK} x={cx} y={y(c) - 4} textAnchor="middle">{vl}</text>}
              {i % stride === 0 && <text fontSize={TICK} x={cx} y={H - B + 14} textAnchor="middle">{labels[i]}</text>}
            </g>
          );
        })}
        <text fontSize={TITLE} x={(L + W - R) / 2} y={H - 6} textAnchor="middle">Latency bucket upper bound (ms unless noted)</text>
        <text fontSize={TITLE} x={12} y={(T + H - B) / 2} textAnchor="middle" transform={`rotate(-90 12 ${(T + H - B) / 2})`}>Requests</text>
      </svg>
    </div>
  );
}
