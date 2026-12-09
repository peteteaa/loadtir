import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  /** What failed, for the notice: "the latency chart". */
  what: string;
  /**
   * Pass a function for inline markup: JSX written directly inside the boundary is evaluated by
   * the parent's render, so its errors would skip this boundary. A function runs in a child.
   */
  children: ReactNode | (() => ReactNode);
}

function Call({ fn }: { fn: () => ReactNode }) {
  return <>{fn()}</>;
}

/**
 * Keeps one section's render error inside that section: it shows a short notice and the rest of
 * the page (status, other charts, the report) keeps working. Route-level errors still go to RouteError.
 */
export class ErrorBoundary extends Component<Props, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error(`Couldn't render ${this.props.what}`, error, info.componentStack);
  }

  render() {
    const { children } = this.props;
    if (!this.state.error) return typeof children === "function" ? <Call fn={children} /> : children;
    return (
      <div className="alert error section-error" role="alert">
        <strong>Couldn't show {this.props.what}.</strong> {this.state.error.message}{" "}
        <button className="small-btn" onClick={() => this.setState({ error: null })}>Try again</button>
      </div>
    );
  }
}
