import { useEffect, useRef, type ReactNode } from "react";
import type { RunStatus, TestStatus } from "@lt/shared/contracts";
import { Doodle } from "./doodles";

export function Spinner({ label }: { label?: string }) {
  return (
    <span role="status" aria-live="polite">
      <span className="spinner" aria-hidden="true" />
      {label && <span style={{ marginLeft: ".6rem" }}>{label}</span>}
      {!label && <span className="sr-only" style={{ position: "absolute", left: -9999 }}>Loading</span>}
    </span>
  );
}

export function ErrorBox({ error, title }: { error: { message: string; details: string[] } | null; title?: string }) {
  if (!error) return null;
  return (
    <div className="alert error" role="alert">
      <strong>{title ? `${title}: ` : ""}{error.message}</strong>
      {error.details.length > 0 && (
        <ul>
          {error.details.map((d, i) => (
            <li key={i}>{d}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function ErrorList({ title, errors }: { title: string; errors: string[] }) {
  if (!errors.length) return null;
  return (
    <div className="alert error" role="alert">
      <strong>{title}</strong>
      <ul>
        {errors.map((d, i) => (
          <li key={i}>{d}</li>
        ))}
      </ul>
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return (
    <div className="card empty">
      <Doodle kind="sleepy" />
      {children}
    </div>
  );
}

const TEST_BADGE: Record<TestStatus, [string, string]> = {
  planning: ["Planning", "info"],
  plan_ready: ["Plan ready", "ok"],
  plan_failed: ["Plan failed", "bad"],
};
const RUN_BADGE: Record<RunStatus, [string, string]> = {
  queued: ["Queued", "neutral"],
  running: ["Running", "info"],
  merging: ["Merging", "info"],
  reporting: ["Reporting", "info"],
  completed: ["Completed", "ok"],
  failed: ["Failed", "bad"],
};

const humanize = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1).replace(/_/g, " ") : "Unknown");

// Work still in progress: the badge's square blinks.
const LIVE = new Set<TestStatus | RunStatus>(["planning", "running", "merging", "reporting"]);

export function TestBadge({ status }: { status: TestStatus }) {
  const [text, cls] = TEST_BADGE[status] ?? [humanize(status), "neutral"];
  return <span className={`badge ${cls}${LIVE.has(status) ? " live" : ""}`}>{text}</span>;
}
export function RunBadge({ status }: { status: RunStatus }) {
  const [text, cls] = RUN_BADGE[status] ?? [humanize(status), "neutral"];
  return <span className={`badge ${cls}${LIVE.has(status) ? " live" : ""}`}>{text}</span>;
}

export function ConfirmDialog(props: {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  busy?: boolean;
  danger?: boolean;
  confirmDisabled?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !props.busy && props.onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  return (
    <div className="dialog-backdrop">
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="dlg-title">
        <h2 id="dlg-title">{props.title}</h2>
        <div className="stack">{props.children}</div>
        <div className="row" style={{ marginTop: "1rem", justifyContent: "flex-end" }}>
          <button ref={ref} onClick={props.onCancel} disabled={props.busy}>Cancel</button>
          <button className={props.danger ? "danger" : "primary"} onClick={props.onConfirm} disabled={props.busy || props.confirmDisabled}>
            {props.busy ? "Working…" : props.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
