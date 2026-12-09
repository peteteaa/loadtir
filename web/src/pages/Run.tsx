import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import type { RunDetailDto, RunResultsDto } from "@lt/shared/api";
import type { RunStatus } from "@lt/shared/contracts";
import { totalDurationSec } from "@lt/shared/plan";
import { isOverflow } from "@lt/shared/histogram";
import { api, ApiRequestError, toErrorInfo } from "../api";
import { Histogram, PercentileChart } from "../components/charts";
import { Markdown } from "../components/Markdown";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { ErrorBox, RunBadge, Spinner } from "../components/ui";
import { formatDuration, formatInt, formatMs, formatPercent } from "../lib/format";
import { startPolling } from "../lib/poll";
import { normalizeResults } from "../lib/results";
import { checkThresholds } from "../lib/thresholds";

type Err = { message: string; details: string[] } | null;
const STAGES: RunStatus[] = ["queued", "running", "merging", "reporting", "completed"];
const isTerminal = (s: RunStatus) => s === "completed" || s === "failed";
/** Results requests retried before giving up: about 40 s of backoff (2 s growing to 15 s). */
const RESULT_TRIES = 6;
/** Worth retrying: results not written yet (404), a server or gateway error, or no connection. */
const retryable = (e: unknown) => !(e instanceof ApiRequestError) || e.status === 0 || e.status === 404 || e.status === 429 || e.status >= 500;

/** The plan's length in seconds, or 0 when the stored plan is malformed (the progress bar then stays empty). */
function plannedSec(plan: RunDetailDto["plan"]): number {
  try {
    const n = totalDurationSec(plan);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

export function RunPage() {
  const { id = "" } = useParams();
  const [run, setRun] = useState<RunDetailDto | null>(null);
  const [error, setError] = useState<Err>(null);
  const [results, setResults] = useState<RunResultsDto | null>(null);
  const [resultsError, setResultsError] = useState<Err>(null);
  const [now, setNow] = useState(() => Date.now());
  const [reloadKey, setReloadKey] = useState(0);
  const [resultsKey, setResultsKey] = useState(0);

  useEffect(() => {
    let live = true;
    const stop = startPolling(async () => {
      try {
        const r = await api.getRun(id);
        if (!live) return "stop";
        setRun(r);
        setError(null);
        return isTerminal(r.status) ? "stop" : { key: r.status };
      } catch (e) {
        if (!live) return "stop";
        setError(toErrorInfo(e));
        if (e instanceof ApiRequestError && e.status === 404) return "stop";
        throw e;
      }
    });
    return () => {
      live = false;
      stop();
    };
  }, [id, reloadKey]);

  const status = run?.status;
  useEffect(() => {
    if (status !== "running") return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [status]);

  // Results can lag the "completed" status or hit a blip: retry with backoff, then offer a button.
  const totals = run?.totals ?? null;
  useEffect(() => {
    if (status !== "completed") return;
    let live = true;
    let tries = 0;
    setResultsError(null);
    const stop = startPolling(async () => {
      try {
        const r = await api.getRunResults(id);
        if (live) setResults(normalizeResults(r, totals));
        return "stop";
      } catch (e) {
        if (!live) return "stop";
        if (++tries >= RESULT_TRIES || !retryable(e)) {
          setResultsError(toErrorInfo(e));
          return "stop";
        }
        throw e;
      }
    });
    return () => {
      live = false;
      stop();
    };
    // totals only seeds a fallback, so a change to it doesn't refetch.
  }, [id, status, reloadKey, resultsKey]);

  if (!run) {
    return error ? (
      <>
        <ErrorBox error={error} title="Could not load run" />
        <div className="row"><button onClick={() => setReloadKey((k) => k + 1)}>Retry</button><Link to="/">Back to tests</Link></div>
      </>
    ) : (
      <Spinner label="Loading run…" />
    );
  }

  const planned = plannedSec(run.plan);
  const elapsed = run.startedAt ? Math.max(0, (now - new Date(run.startedAt).getTime()) / 1000) : 0;
  const pct = planned > 0 ? Math.min(99, (elapsed / planned) * 100) : 0;

  return (
    <>
      <div className="row between">
        <h1 style={{ margin: 0 }}>Run</h1>
        <RunBadge status={run.status} />
      </div>
      <p><Link to={`/tests/${run.testId}`}>Back to the plan</Link></p>
      {error && <ErrorBox error={error} title="Connection problem (still retrying)" />}

      <div className="card stack">
        <ol className="stepper" aria-label="Run progress">
          {STAGES.map((s, i) => {
            const cur = STAGES.indexOf(run.status === "failed" ? "queued" : run.status);
            const cls = run.status === "failed" ? "" : i < cur || run.status === "completed" ? "done" : i === cur ? "current" : "";
            return <li key={s} className={cls} aria-current={cls === "current" ? "step" : undefined}>{cls === "done" ? "✓ " : ""}{s[0]!.toUpperCase() + s.slice(1)}</li>;
          })}
          {run.status === "failed" && <li className="failed">Failed</li>}
        </ol>
        {run.status === "failed" && <div className="alert error" role="alert"><strong>The run failed.</strong> {run.error ?? "No error message was recorded."}</div>}
        {run.status === "running" && (
          <div>
            <div className="row between small muted"><span>Elapsed {formatDuration(elapsed)}</span><span>Planned {formatDuration(planned)}</span></div>
            <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)} aria-label="Run progress"><div style={{ width: `${pct}%` }} /></div>
          </div>
        )}
        {!isTerminal(run.status) && run.status !== "running" && <Spinner label={`${run.status[0]!.toUpperCase() + run.status.slice(1)}…`} />}
      </div>

      {run.status === "completed" && (
        <>
          {resultsError && !results && (
            <>
              <ErrorBox error={resultsError} title="Could not load results" />
              <div className="row"><button onClick={() => setResultsKey((k) => k + 1)}>Retry</button></div>
            </>
          )}
          {!results && !resultsError && <Spinner label="Loading results…" />}
          {results && (
            <ErrorBoundary what="the results">
              <Results run={run} results={results} />
            </ErrorBoundary>
          )}
        </>
      )}
    </>
  );
}

function Results({ run, results }: { run: RunDetailDto; results: RunResultsDto }) {
  const worst = results.steps.reduce<number | null>((m, s) => (s.p95Ms === null ? m : m === null ? s.p95Ms : Math.max(m, s.p95Ms)), null);
  const hasThresholds = run.plan.thresholds && (run.plan.thresholds.p95Ms !== undefined || run.plan.thresholds.maxErrorRate !== undefined);
  return (
    <>
      <div className="tiles">
        <div className="tile"><div className="v">{formatInt(results.totals.requests)}</div><div className="l">Requests</div></div>
        <div className="tile"><div className="v">{results.totals.rps}</div><div className="l">Average rps</div></div>
        <div className="tile"><div className="v">{formatPercent(results.totals.errorRate)}</div><div className="l">Error rate</div></div>
        <div className="tile"><div className="v">{formatMs(worst)}</div><div className="l">Worst step p95</div></div>
      </div>

      <div className="card">
        <h2>Per-step results</h2>
        <div className="table-wrap">
          <table className="wide">
            <thead>
              <tr><th>Step</th><th className="num">Requests</th><th className="num">rps</th><th className="num">Errors</th><th className="num">p50</th><th className="num">p95</th><th className="num">p99</th>{hasThresholds && <th>Thresholds</th>}</tr>
            </thead>
            <tbody>
              {results.steps.map((s) => {
                const th = checkThresholds(s, run.plan.thresholds);
                return (
                  <tr key={s.stepId}>
                    <td className="mono nowrap">{s.label}</td>
                    <td className="num">{formatInt(s.requests)}</td>
                    <td className="num">{s.rps}</td>
                    <td className="num">{formatPercent(s.errorRate)}</td>
                    <td className="num">{formatMs(s.p50Ms)}</td>
                    <td className="num">{formatMs(s.p95Ms)}</td>
                    <td className="num">{formatMs(s.p99Ms)}</td>
                    {hasThresholds && (
                      <td>{th.pass === null ? "" : th.pass ? <span className="pass">Pass</span> : <span className="failt">Fail</span>}{th.failures.length > 0 && <span className="muted small"> {th.failures.join(", ")}</span>}</td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {results.steps.some((s) => isOverflow(s.p99Ms) || isOverflow(s.p95Ms)) && <p className="hint">"&gt; 10 s" means the percentile fell beyond the largest histogram bucket.</p>}
      </div>

      <div className="card">
        <h2>Latency percentiles</h2>
        {results.steps.length ? <ErrorBoundary what="the percentile chart"><PercentileChart steps={results.steps} /></ErrorBoundary> : <p className="muted">No steps reported results.</p>}
      </div>

      <div className="card stack">
        <h2>Latency distribution</h2>
        {results.steps.map((s) => (
          <div key={s.stepId}>
            <h3 className="mono">{s.label}</h3>
            <ErrorBoundary what={`the histogram for ${s.label}`}>
              {s.requests > 0 ? <Histogram step={s} boundsMs={results.bucketBoundsMs} /> : <p className="muted small">No requests completed for this step.</p>}
            </ErrorBoundary>
          </div>
        ))}
      </div>

      <div className="card">
        <h2>AI report</h2>
        {run.reportError && <div className="alert error" role="alert">The AI report failed: {run.reportError.replace(/\.$/, "")}. The results above are still valid.</div>}
        <ErrorBoundary what="the AI report">
          {run.reportMd ? <Markdown md={run.reportMd} /> : !run.reportError && <p className="muted">No report was generated.</p>}
        </ErrorBoundary>
      </div>
    </>
  );
}
