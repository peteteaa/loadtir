import { Link } from "react-router";

export function NotFoundPage() {
  return (
    <div className="card empty">
      <h1>Page not found</h1>
      <p>That page does not exist.</p>
      <Link className="btn primary" to="/">Back to tests</Link>
    </div>
  );
}
