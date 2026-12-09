import { isOverflow } from "@lt/shared/histogram";

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

export function formatMs(ms: number | null): string {
  if (!finite(ms)) return "n/a";
  if (isOverflow(ms)) return "> 10 s";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${ms < 10 ? ms.toFixed(1) : Math.round(ms)} ms`;
}

/** 0 -> "0%"; below 1%: 2 significant digits; 1% and above: 1 decimal ("100%" stays whole). */
export function formatPercent(rate: number): string {
  if (!finite(rate)) return "n/a";
  if (rate === 0) return "0%";
  const p = rate * 100;
  if (p < 1) return `${Number(p.toPrecision(2))}%`;
  if (p >= 100) return "100%";
  return `${p.toFixed(1)}%`;
}

export function formatInt(n: number): string {
  if (!finite(n)) return "n/a";
  return Math.round(n).toLocaleString("en-US");
}

export function formatDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m === 0) return `${r}s`;
  return r === 0 ? `${m}m` : `${m}m ${r}s`;
}

export function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`;
}

export function formatDateTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function formatRelative(iso: string, now = Date.now()): string {
  const diff = Math.round((now - new Date(iso).getTime()) / 1000);
  if (diff < 45) return "just now";
  if (diff < 3600) return `${Math.round(diff / 60)} min ago`;
  if (diff < 86400) return `${Math.round(diff / 3600)} h ago`;
  if (diff < 86400 * 30) return `${Math.round(diff / 86400)} d ago`;
  return formatDateTime(iso);
}

/** Label for histogram bucket i given the finite upper bounds (bucketBoundsMs). */
export function bucketLabel(boundsMs: readonly number[], i: number): string {
  if (i >= boundsMs.length) return `> ${boundsMs.length ? boundsMs[boundsMs.length - 1]! / 1000 : 10} s`;
  const b = boundsMs[i]!;
  return b >= 1000 ? `${b / 1000}s` : `${b}`;
}

export function formatCompact(n: number): string {
  if (!finite(n)) return "0";
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${+(n / 1000).toFixed(1)}k`;
  return String(n);
}
