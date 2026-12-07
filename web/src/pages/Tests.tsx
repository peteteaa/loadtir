import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { api, toErrorInfo } from "../api";
import { ConfirmDialog, Empty, ErrorBox, Spinner, TestBadge } from "../components/ui";
import { formatRelative, truncate } from "../lib/format";
import { useAsync } from "../lib/useAsync";

export function TestsPage() {
  const { data, error, loading, reload } = useAsync(() => api.listTests(), []);
  const navigate = useNavigate();
  const [toDelete, setToDelete] = useState<{ id: string; goal: string } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<{ message: string; details: string[] } | null>(null);

  async function confirmDelete() {
    if (!toDelete) return;
    setDeleting(true);
    try {
      await api.deleteTest(toDelete.id);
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
      <div className="row between" style={{ marginBottom: "1rem" }}>
        <h1 style={{ margin: 0 }}>Tests</h1>
        <Link className="btn primary" to="/tests/new">New test</Link>
      </div>
      <ErrorBox error={error} title="Could not load tests" />
      <ErrorBox error={deleteError} title="Could not delete test" />
      {error && <button onClick={reload}>Retry</button>}
      {loading && !data && <Spinner label="Loading tests…" />}
      {data && data.tests.length === 0 && (
        <Empty>
          <p>No tests yet. Describe a load-test goal and the AI will draft a plan.</p>
          <Link className="btn primary" to="/tests/new">New test</Link>
        </Empty>
      )}
      {data && data.tests.length > 0 && (
        <div className="card table-wrap">
          <table>
            <thead>
              <tr><th>Goal</th><th>Target</th><th>Status</th><th>Updated</th><th><span style={{ position: "absolute", left: -9999 }}>Actions</span></th></tr>
            </thead>
            <tbody>
              {[...data.tests].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((t) => (
                <tr key={t.id} className="link-row" onClick={() => navigate(`/tests/${t.id}`)}>
                  <td><Link to={`/tests/${t.id}`} onClick={(e) => e.stopPropagation()}>{truncate(t.goal, 80)}</Link></td>
                  <td>{t.targetName}</td>
                  <td><TestBadge status={t.status} /></td>
                  <td className="muted">{formatRelative(t.updatedAt)}</td>
                  <td>
                    <button
                      className="danger"
                      aria-label={`Delete test: ${truncate(t.goal, 60)}`}
                      onClick={(e) => { e.stopPropagation(); setToDelete({ id: t.id, goal: t.goal }); }}
                    >Delete</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {toDelete && (
        <ConfirmDialog title="Delete test?" confirmLabel="Delete" danger busy={deleting} onConfirm={confirmDelete} onCancel={() => setToDelete(null)}>
          <p>Delete this test and its runs? Results are deleted too. This cannot be undone.</p>
        </ConfirmDialog>
      )}
    </>
  );
}
