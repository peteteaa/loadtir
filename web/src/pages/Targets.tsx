import { useState, type FormEvent } from "react";
import { validateCreateTarget } from "@lt/shared/api";
import type { TargetKind } from "@lt/shared/plan";
import { api, toErrorInfo } from "../api";
import { ConfirmDialog, Empty, ErrorBox, ErrorList, Spinner } from "../components/ui";
import { formatDateTime } from "../lib/format";
import { useAsync } from "../lib/useAsync";

export function TargetsPage() {
  const { data, error, loading, reload } = useAsync(() => api.listTargets(), []);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<TargetKind>("rest");
  const [baseUrl, setBaseUrl] = useState("");
  const [specUrl, setSpecUrl] = useState("");
  const [formErrors, setFormErrors] = useState<string[]>([]);
  const [serverError, setServerError] = useState<{ message: string; details: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [toDelete, setToDelete] = useState<{ id: string; name: string } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<{ message: string; details: string[] } | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setServerError(null);
    const body = { name, kind, baseUrl, specUrl: kind === "rest" && specUrl.trim() ? specUrl : null };
    const v = validateCreateTarget(body);
    if (!v.ok) return setFormErrors(v.errors);
    setFormErrors([]);
    setBusy(true);
    try {
      await api.createTarget(body);
      setName("");
      setBaseUrl("");
      setSpecUrl("");
      reload();
    } catch (err) {
      setServerError(toErrorInfo(err));
    } finally {
      setBusy(false);
    }
  }

  async function confirmDelete() {
    if (!toDelete) return;
    setDeleting(true);
    try {
      await api.deleteTarget(toDelete.id);
      setToDelete(null);
      setDeleteError(null);
      reload();
    } catch (err) {
      setDeleteError(toErrorInfo(err));
      setToDelete(null);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <>
      <h1>Targets</h1>
      <ErrorBox error={error} title="Could not load targets" />
      <ErrorBox error={deleteError} title="Could not delete target" />
      {error && <button onClick={reload}>Retry</button>}
      {loading && !data && <Spinner label="Loading targets…" />}
      {data && data.targets.length === 0 && <Empty>No targets yet. Add your first API below.</Empty>}
      {data && data.targets.length > 0 && (
        <div className="card table-wrap">
          <table>
            <thead>
              <tr><th>Name</th><th>Kind</th><th>Base URL</th><th>Created</th><th><span style={{ position: "absolute", left: -9999 }}>Actions</span></th></tr>
            </thead>
            <tbody>
              {data.targets.map((t) => (
                <tr key={t.id}>
                  <td>{t.name}</td>
                  <td><span className="badge neutral">{t.kind === "rest" ? "REST" : "MCP"}</span></td>
                  <td className="mono" style={{ overflowWrap: "anywhere" }}>{t.baseUrl}</td>
                  <td className="muted">{formatDateTime(t.createdAt)}</td>
                  <td><button className="danger" onClick={() => setToDelete({ id: t.id, name: t.name })} aria-label={`Delete ${t.name}`}>Delete</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <form className="card stack" onSubmit={submit} noValidate>
        <h2>Add target</h2>
        <ErrorList title="Fix these first" errors={formErrors} />
        <ErrorBox error={serverError} title="The server rejected the target" />
        <div>
          <label htmlFor="t-name">Name</label>
          <input id="t-name" type="text" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
        </div>
        <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
          <legend style={{ fontWeight: 600, marginBottom: ".25rem", padding: 0 }}>Kind</legend>
          <div className="radios">
            <label><input type="radio" name="kind" checked={kind === "rest"} onChange={() => setKind("rest")} /> REST (OpenAPI)</label>
            <label><input type="radio" name="kind" checked={kind === "mcp"} onChange={() => setKind("mcp")} /> MCP server</label>
          </div>
        </fieldset>
        <div>
          <label htmlFor="t-base">{kind === "rest" ? "Base URL" : "MCP endpoint URL"}</label>
          <input id="t-base" type="url" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder={kind === "rest" ? "https://api.example.com/v1" : "https://mcp.example.com/mcp"} />
          <div className="hint">Must be a public http(s) address. Private and local addresses are blocked.</div>
        </div>
        {kind === "rest" && (
          <div>
            <label htmlFor="t-spec">OpenAPI spec URL <span className="muted">(optional)</span></label>
            <input id="t-spec" type="url" value={specUrl} onChange={(e) => setSpecUrl(e.target.value)} placeholder="https://api.example.com/openapi.json" aria-describedby="t-spec-hint" />
            <div className="hint" id="t-spec-hint">Leave blank to look for it on the base URL at the usual paths, such as /openapi.json, /swagger.json and /v3/api-docs.</div>
          </div>
        )}
        <div><button className="primary" type="submit" disabled={busy}>{busy ? "Adding…" : "Add target"}</button></div>
      </form>

      {toDelete && (
        <ConfirmDialog title="Delete target?" confirmLabel="Delete" danger busy={deleting} onConfirm={confirmDelete} onCancel={() => setToDelete(null)}>
          <p>Delete <strong>{toDelete.name}</strong>? Its tests and runs are deleted too. This cannot be undone.</p>
        </ConfirmDialog>
      )}
    </>
  );
}
