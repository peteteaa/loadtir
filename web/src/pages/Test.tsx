import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import type { TestDetailDto } from "@lt/shared/api";
import { CAPS, checkAuthToken, isPerStep, peakRps, totalPeakRps, planNeedsToken, stepLabel, totalDurationSec, validatePlan, withPeakRps, withRateScope, type Plan } from "@lt/shared/plan";
import { api, ApiRequestError, toErrorInfo } from "../api";
import { starterPlan } from "../api/plans";
import { tokenCurl } from "../lib/authScript";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { RpsChart } from "../components/charts";
import { ConfirmDialog, ErrorBox, ErrorList, RunBadge, Spinner, TestBadge } from "../components/ui";
import { formatDateTime, formatDuration } from "../lib/format";
import { startPolling } from "../lib/poll";
import { useAsync } from "../lib/useAsync";
import { addStepToPlanText, httpStepTemplate, isValidStepPath, mcpStepTemplate, takenIds } from "../lib/stepTemplate";

export function TestPage() {
  const { id = "" } = useParams();
  const { data: test, error, loading, reload } = useAsync(() => api.getTest(id), [id]);

  const status = test?.status;
  useEffect(() => {
    if (status !== "planning") return;
    // Terminal statuses are plan_ready / plan_failed: stop polling and reload the page data once.
    return startPolling(async () => {
      const t = await api.getTest(id);
      if (t.status === "planning") return { key: t.status };
      reload();
      return "stop";
    });
  }, [status, id, reload]);

  if (error && !test) {
    return (
      <>
        <ErrorBox error={error} title="Could not load test" />
        <div className="row">
          <button onClick={reload}>Retry</button>
          <Link to="/">Back to tests</Link>
        </div>
      </>
    );
  }
  if (!test) return loading ? <Spinner label="Loading test…" /> : null;
  return <TestView test={test} reload={reload} />;
}

function TestView({ test, reload }: { test: TestDetailDto; reload: () => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<{ message: string; details: string[] } | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [approving, setApproving] = useState(false);
  const [authToken, setAuthToken] = useState("");
  const [runError, setRunError] = useState<{ message: string; details: string[] } | null>(null);
  const [confirmDel, setConfirmDel] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<{ message: string; details: string[] } | null>(null);
  const navigate = useNavigate();

  async function confirmDelete() {
    setDeleting(true);
    try {
      await api.deleteTest(test.id);
      navigate("/");
    } catch (e) {
      setDeleteError(toErrorInfo(e));
      setConfirmDel(false);
      setDeleting(false);
      if (e instanceof ApiRequestError && e.status === 404) reload();
    }
  }

  const parsed = useMemo(() => {
    if (!editing) return null;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (e) {
      return { ok: false as const, errors: [`JSON syntax error: ${(e as Error).message}`] };
    }
    return validatePlan(value, { targetKind: test.target.kind });
  }, [editing, text, test.target.kind]);

  function startEdit(plan: Plan) {
    setText(JSON.stringify(plan, null, 2));
    setSaveError(null);
    setEditing(true);
  }

  async function save() {
    if (!parsed?.ok) return;
    setSaving(true);
    setSaveError(null);
    try {
      await api.updatePlan(test.id, parsed.plan);
      setEditing(false);
      reload();
    } catch (e) {
      setSaveError(toErrorInfo(e));
    } finally {
      setSaving(false);
    }
  }

  // Cancelling keeps the token typed on the card; it's cleared once a run starts or the page closes.
  function closeConfirm() {
    setConfirm(false);
  }

  async function approve() {
    const needsToken = !!test.plan && planNeedsToken(test.plan);
    if (needsToken && checkAuthToken(authToken) !== null) return;
    setApproving(true);
    setRunError(null);
    try {
      const run = needsToken ? await api.createRun(test.id, { authToken }) : await api.createRun(test.id);
      setAuthToken("");
      navigate(`/runs/${run.id}`);
    } catch (e) {
      setRunError(toErrorInfo(e));
      closeConfirm();
      setApproving(false);
      if (e instanceof ApiRequestError && e.status === 404) reload();
    }
  }

  const plan = test.plan;
  return (
    <>
      <div className="row between">
        <h1 style={{ margin: 0 }}>Plan review</h1>
        <div className="row">
          <TestBadge status={test.status} />
          <button className="danger" onClick={() => { setDeleteError(null); setConfirmDel(true); }}>Delete test</button>
        </div>
      </div>
      <ErrorBox error={deleteError} title="Could not delete test" />
      <div className="card" style={{ marginTop: "1rem" }}>
        <div className="muted small">Goal · {test.target.name} ({test.target.kind === "rest" ? "REST" : "MCP"}) · {formatDateTime(test.createdAt)}</div>
        <p style={{ margin: ".4rem 0 0", overflowWrap: "anywhere" }}>{test.goal}</p>
      </div>

      {test.status === "planning" && (
        <div className="card empty"><Spinner label="AI is drafting a plan…" /><p className="small">This usually takes a few seconds. The page updates by itself.</p></div>
      )}

      {test.status === "plan_failed" && !editing && (
        <div className="card stack">
          <div className="alert error" role="alert"><strong>Planning failed.</strong> {test.planError || "No reason was recorded. Try a more specific goal, or write the plan by hand."}</div>
          <div><button className="primary" onClick={() => startEdit(starterPlan(test.target.kind))}>Write the plan by hand</button></div>
        </div>
      )}

      <ErrorBox error={runError} title="Could not start the run" />

      {plan && !editing && (
        <>
          <ErrorBoundary what="the plan">
            <PlanSummary plan={plan} source={test.planSource} />
          </ErrorBoundary>
          <ErrorBoundary what="the plan settings">{() => (<>
          <RateCard key={test.id} testId={test.id} plan={plan} onSaved={reload} />
          {(plan.auth || planNeedsToken(plan)) && (
            <div className="card stack">
              <h2 style={{ margin: 0 }}>Authentication</h2>
              <AuthHelp plan={plan} baseUrl={test.target.baseUrl} />
              {planNeedsToken(plan) && <TokenField id="auth-token-card" value={authToken} onChange={setAuthToken} />}
            </div>
          )}
          </>)}</ErrorBoundary>
          {/* Outside the boundaries: a plan that won't display can still be opened and fixed. */}
          <div className="row" style={{ marginBottom: "1rem" }}>
            <button className="primary" onClick={() => setConfirm(true)}>Approve and run</button>
            <button onClick={() => startEdit(plan)}>Edit plan</button>
          </div>
        </>
      )}

      {editing && (
        <div className="card stack">
          <h2>Edit plan</h2>
          <AddStep kind={test.target.kind} text={text} setText={setText} />
          <div>
            <label htmlFor="plan-json">Plan JSON</label>
            <textarea id="plan-json" className="code" spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} aria-invalid={parsed?.ok === false} />
          </div>
          {parsed?.ok === false && <ErrorList title={`${parsed.errors.length} problem${parsed.errors.length === 1 ? "" : "s"} in the plan`} errors={parsed.errors} />}
          {parsed?.ok && <div className="alert info">Plan is valid: peak {peakLabel(parsed.plan)} for {formatDuration(totalDurationSec(parsed.plan))}.</div>}
          <ErrorBox error={saveError} title="The server rejected the plan" />
          <div className="row">
            <button className="primary" disabled={!parsed?.ok || saving} onClick={save}>{saving ? "Saving…" : "Save plan"}</button>
            <button disabled={saving} onClick={() => setEditing(false)}>Cancel</button>
          </div>
        </div>
      )}

      <div className="card">
        <h2>Runs</h2>
        {test.runs.length === 0 ? (
          <p className="muted">No runs yet.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Status</th><th>Created</th><th /></tr></thead>
              <tbody>
                {test.runs.map((r) => (
                  <tr key={r.id}>
                    <td><RunBadge status={r.status} /></td>
                    <td>{formatDateTime(r.createdAt)}</td>
                    <td><Link to={`/runs/${r.id}`}>View run</Link></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {confirmDel && (
        <ConfirmDialog title="Delete test?" confirmLabel="Delete" danger busy={deleting} onConfirm={confirmDelete} onCancel={() => setConfirmDel(false)}>
          <p>Delete this test and its {test.runs.length} run{test.runs.length === 1 ? "" : "s"}? Results are deleted too. This cannot be undone.</p>
        </ConfirmDialog>
      )}

      {confirm && plan && (
        <ConfirmDialog
          title="Approve and run?"
          confirmLabel="Start run"
          busy={approving}
          confirmDisabled={planNeedsToken(plan) && checkAuthToken(authToken) !== null}
          onConfirm={approve}
          onCancel={closeConfirm}
        >
          {planNeedsToken(plan) && (
            <>
              <TokenField id="auth-token" value={authToken} onChange={setAuthToken} />
              {authToken === "" && <p className="small muted" style={{ margin: 0 }}>See <strong>Authentication</strong> on the page for how to get one.</p>}
            </>
          )}
          <p>This sends real traffic to <strong>{hostOf(test.target.baseUrl)}</strong>.</p>
          <ul>
            <li>Peak load: <strong>{peakLabel(plan)}</strong></li>
            <li>Total duration: <strong>{formatDuration(totalDurationSec(plan))}</strong></li>
          </ul>
          <p className="small muted">Only run load tests against APIs you own or have permission to test.</p>
        </ConfirmDialog>
      )}
    </>
  );
}

/**
 * The rate and what it applies to. Split evenly: the rate is the total, each of n endpoints gets
 * rate / n. Each endpoint: every endpoint gets the rate on its own. Changing the number scales the
 * whole ramp so its peak is the new rate; switching mode keeps the number.
 */
function RateCard({ testId, plan, onSaved }: { testId: string; plan: Plan; onSaved: () => void }) {
  const rate = peakRps(plan);
  const n = plan.steps.length;
  const perStep = isPerStep(plan);
  const [text, setText] = useState(String(rate));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ message: string; details: string[] } | null>(null);
  useEffect(() => setText(String(rate)), [rate]);

  const typed = Number(text);
  const typedOk = /^\d+$/.test(text.trim()) && typed >= 1;
  const maxRate = perStep ? Math.floor(CAPS.maxRps / n) : CAPS.maxRps;
  const dirty = typedOk ? typed !== rate : text.trim() !== String(rate);
  const inputError = !dirty
    ? null
    : !typedOk
      ? "Enter a whole number of requests per second, 1 or more."
      : typed > maxRate
        ? perStep
          ? `${typed} rps on each of ${n} endpoints is ${typed * n} rps, over the ${CAPS.maxRps} rps limit. Use ${maxRate} or less, or split it evenly.`
          : `Over the ${CAPS.maxRps} rps limit.`
        : null;
  const eachTotal = rate * n;
  const eachOverCap = !perStep && eachTotal > CAPS.maxRps;

  async function save(next: Plan) {
    const v = validatePlan(next);
    if (!v.ok) {
      setError({ message: "That change would make the plan invalid.", details: v.errors });
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api.updatePlan(testId, next);
      onSaved();
    } catch (e) {
      setError(toErrorInfo(e));
    } finally {
      setSaving(false);
    }
  }
  const applyRate = () => {
    if (dirty && typedOk && !inputError) void save(withPeakRps(plan, typed));
  };

  const fmt = (x: number) => (Number.isInteger(x) ? String(x) : x.toFixed(1));
  return (
    <div className="card stack">
      <div className="rate-row">
        <div>
          <label htmlFor="peak-rps">Rate</label>
          <div className="row" style={{ gap: ".5rem", alignItems: "center", flexWrap: "nowrap" }}>
            <input
              id="peak-rps"
              type="number"
              inputMode="numeric"
              min={1}
              max={maxRate}
              step={1}
              value={text}
              disabled={saving}
              aria-invalid={inputError ? true : undefined}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && applyRate()}
              style={{ width: "7rem" }}
            />
            <span>rps</span>
          </div>
        </div>
        {n >= 2 && (
          <div style={{ flex: 1, minWidth: "16rem" }}>
            <label htmlFor="rate-scope">Applies to</label>
            <select
              id="rate-scope"
              value={perStep ? "perStep" : "total"}
              disabled={saving || dirty}
              onChange={(e) => void save(withRateScope(plan, e.target.value as "total" | "perStep"))}
            >
              <option value="total">Split evenly: {fmt(rate / n)} rps on each of {n} endpoints, {rate} rps total</option>
              <option value="perStep" disabled={eachOverCap}>
                Each endpoint gets {rate} rps: {eachTotal} rps total{eachOverCap ? `, over the ${CAPS.maxRps} rps limit` : ""}
              </option>
            </select>
          </div>
        )}
        {dirty && (
          <div className="row" style={{ gap: ".5rem" }}>
            <button className="primary" disabled={saving || !!inputError} onClick={applyRate}>{saving ? "Saving…" : "Set rate"}</button>
            <button disabled={saving} onClick={() => setText(String(rate))}>Cancel</button>
          </div>
        )}
      </div>
      <div className="hint">
        {inputError ??
          (n < 2
            ? `The endpoint gets ${rate} rps at the peak.`
            : perStep
              ? `Every endpoint gets ${rate} rps on its own: ${eachTotal} rps total at the peak.`
              : eachOverCap
                ? `${rate} rps is shared evenly by the ${n} endpoints. To give each endpoint its own rate, set it to ${Math.floor(CAPS.maxRps / n)} rps or less first.`
                : `${rate} rps is shared evenly by the ${n} endpoints.`)}
        {plan.load.stages.length > 1 || plan.load.startRps !== rate ? " The ramp keeps its shape; this is its peak." : ""}
      </div>
      <ErrorBox error={error} title="The rate wasn't changed" />
    </div>
  );
}

function AddStep({ kind, text, setText }: { kind: "rest" | "mcp"; text: string; setText: (t: string) => void }) {
  const [method, setMethod] = useState("GET");
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const rest = kind === "rest";
  const write = method === "POST" || method === "PUT" || method === "PATCH";

  function add() {
    const v = value.trim();
    if (rest && !isValidStepPath(v)) return setError("Path must start with / and have no spaces, ? or #");
    if (!rest && !v) return setError("Enter the tool name");
    const taken = takenIds(text);
    const r = addStepToPlanText(text, rest ? httpStepTemplate(method, v, taken) : mcpStepTemplate(v, taken));
    if (!r.ok) return setError(r.error);
    setError(null);
    setText(r.text);
    setValue("");
  }

  const errId = "add-step-error";
  return (
    <div className="stack" role="group" aria-labelledby="add-step-title">
      <h3 id="add-step-title" style={{ margin: 0 }}>Add step</h3>
      <div className="row" style={{ alignItems: "flex-end" }}>
        {rest && (
          <div>
            <label htmlFor="add-step-method">Request type</label>
            <select id="add-step-method" value={method} onChange={(e) => setMethod(e.target.value)}>
              {["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => <option key={m}>{m}</option>)}
            </select>
          </div>
        )}
        <div style={{ flex: 1, minWidth: "12rem" }}>
          <label htmlFor="add-step-value">{rest ? "Path" : "Tool name"}</label>
          <input
            id="add-step-value"
            type="text"
            value={value}
            placeholder={rest ? "/api/pizza" : "search"}
            aria-invalid={error !== null}
            aria-describedby={error ? errId : undefined}
            onChange={(e) => { setValue(e.target.value); setError(null); }}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }}
          />
        </div>
        <button type="button" onClick={add}>Add step</button>
      </div>
      {error && <div id={errId} className="alert error" role="alert">{error}</div>}
      {rest && method === "DELETE" && <div className="hint">DELETE removes data on the target. Only use it on test data.</div>}
      {rest && (
        <div className="hint">
          {write
            ? 'Fill in "body" with the JSON the endpoint expects, and "headers" if it needs auth (for example {"Authorization": "Bearer {{token}}"}; you\'ll be asked for the token when you run). Add "expectStatus": [201] if success isn\'t 200–399.'
            : 'Put query parameters in "query", for example {"page": "1"}.'}
        </div>
      )}
    </div>
  );
}

/**
 * How to get a token. The command starts as the one tokenCurl builds (never AI-written shell) and can
 * be edited in place, e.g. to fill in <USERNAME>. Edits live only in this component's state.
 */
function AuthHelp({ plan, baseUrl }: { plan: Plan; baseUrl: string }) {
  const req = plan.auth?.tokenRequest;
  const generated = req ? tokenCurl(baseUrl, req) : null;
  const [edited, setEdited] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // A new plan brings a new command: drop edits made to the old one.
  useEffect(() => setEdited(null), [generated]);
  const cmd = edited ?? generated;
  return (
    <div className="stack">
      {plan.auth ? (
        <p style={{ margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{plan.auth.instructions}</p>
      ) : (
        <p style={{ margin: 0 }}>Steps use {"{{token}}"}: enter a token below or when you start a run.</p>
      )}
      {req && cmd !== null && (
        <>
          <p className="small" style={{ margin: 0 }}>
            Run this in your own terminal to get a token. Replace the &lt;PLACEHOLDERS&gt; with your own details here or after
            pasting; as generated it only contacts {hostOf(baseUrl)}.
          </p>
          <label htmlFor="token-curl" className="small muted">Command (editable)</label>
          <textarea
            id="token-curl"
            className="code"
            value={cmd}
            onChange={(e) => {
              setEdited(e.target.value);
              setCopied(false);
            }}
            rows={Math.min(10, cmd.split("\n").length + 1)}
            spellCheck={false}
            autoComplete="off"
            style={{ minHeight: 0, resize: "vertical" }}
          />
          <div className="row">
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(cmd).then(() => setCopied(true), () => undefined);
              }}
            >
              {copied ? "Copied" : "Copy"}
            </button>
            {edited !== null && edited !== generated && (
              <button type="button" onClick={() => { setEdited(null); setCopied(false); }}>Reset</button>
            )}
          </div>
          <p className="small" style={{ margin: 0 }}>The token is the <code>{req.tokenField}</code> field of the JSON it prints.</p>
          <p className="small muted" style={{ margin: 0 }}>
            Written by AI from the API spec — check it before running. What you type here stays on this page: it isn't saved or sent anywhere.
          </p>
        </>
      )}
    </div>
  );
}

/** The run's auth token. Page state only: never stored, sent once when a run starts. */
function TokenField({ value, onChange, id }: { value: string; onChange: (v: string) => void; id: string }) {
  const [show, setShow] = useState(false);
  const problem = value !== "" ? checkAuthToken(value) : null;
  return (
    <div>
      <label htmlFor={id}>Auth token</label>
      <div className="row" style={{ flexWrap: "nowrap" }}>
        <input
          id={id}
          type={show ? "text" : "password"}
          autoComplete="off"
          spellCheck={false}
          placeholder="Paste your token"
          value={value}
          onChange={(e) => onChange(e.target.value.trim())}
          aria-invalid={problem !== null}
          aria-describedby={problem ? `${id}-error` : undefined}
          style={{ flex: 1 }}
        />
        <button type="button" onClick={() => setShow((s) => !s)} aria-pressed={show}>{show ? "Hide" : "Show"}</button>
      </div>
      {problem && <div id={`${id}-error`} className="alert error" role="alert">{problem}</div>}
      <div className="hint">Kept on this page only and sent once when you start a run. It is never saved.</div>
    </div>
  );
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** "100 rps", or "400 rps (100 rps × 4 endpoints)" in perStep mode. */
function peakLabel(plan: Plan): string {
  return isPerStep(plan) ? `${totalPeakRps(plan)} rps (${peakRps(plan)} rps × ${plan.steps.length} endpoints)` : `${peakRps(plan)} rps`;
}

function PlanSummary({ plan, source }: { plan: Plan; source: "ai" | "user" | null }) {
  // Each endpoint's rate at the peak: the full rate in perStep mode, an even share otherwise.
  const each = isPerStep(plan) ? peakRps(plan) : peakRps(plan) / plan.steps.length;
  const eachLabel = `${Number.isInteger(each) ? each : each.toFixed(1)} rps`;
  const perStep = isPerStep(plan);
  const n = plan.steps.length;
  // The chart shows the total request rate, so scale every point by the step count in perStep mode.
  const chartPlan: Plan = perStep
    ? { ...plan, load: { ...plan.load, startRps: plan.load.startRps * n, stages: plan.load.stages.map((s) => ({ ...s, targetRps: s.targetRps * n })) } }
    : plan;
  return (
    <div className="card stack">
      <div className="row between">
        <h2 style={{ margin: 0 }}>{plan.title}</h2>
        <span className={`badge ${source === "ai" ? "info" : "neutral"}`}>{source === "ai" ? "AI" : "Edited"}</span>
      </div>
      <div className="tiles" style={{ marginBottom: 0 }}>
        <Stat label={perStep ? `Peak rps (${peakRps(plan)} × ${n} endpoints)` : "Peak rps"} value={String(totalPeakRps(plan))} />
        <Stat label="Total duration" value={formatDuration(totalDurationSec(plan))} />
        <Stat label={`Max VUs (cap ${CAPS.maxVUs})`} value={String(plan.load.maxVUs)} />
        <Stat label="Shards" value={String(plan.shards)} />
      </div>
      <div>
        <h3>Target request rate</h3>
        <RpsChart plan={chartPlan} />
      </div>
      <div>
        <h3>Steps</h3>
        <div className="table-wrap">
          <table className="mid">
            <thead><tr><th>Request</th><th>Name</th><th className="num">Rate at peak</th></tr></thead>
            <tbody>
              {plan.steps.map((s) => (
                <tr key={s.id}>
                  <td className="mono nowrap">{stepLabel(s)}</td>
                  <td className="muted">{s.id}</td>
                  <td className="num">{eachLabel}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <div>
        <h3>Thresholds</h3>
        {plan.thresholds && (plan.thresholds.p95Ms !== undefined || plan.thresholds.maxErrorRate !== undefined) ? (
          <ul style={{ margin: 0 }}>
            {plan.thresholds.p95Ms !== undefined && <li>p95 latency at most {plan.thresholds.p95Ms} ms</li>}
            {plan.thresholds.maxErrorRate !== undefined && <li>Error rate at most {plan.thresholds.maxErrorRate * 100}%</li>}
          </ul>
        ) : (
          <p className="muted" style={{ margin: 0 }}>None set.</p>
        )}
      </div>
      {plan.notes && (
        <div>
          <h3>Notes</h3>
          <p style={{ margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{plan.notes}</p>
        </div>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="tile">
      <div className="v">{value}</div>
      <div className="l">{label}</div>
    </div>
  );
}
