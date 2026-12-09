import { Link } from "react-router";
import { Doodle } from "../components/doodles";

export function NotFoundPage() {
  return (
    <div className="card empty">
      <Doodle kind="lost" />
      <h1>Page not found</h1>
      <p>That page does not exist.</p>
      <Link className="btn primary" to="/">Back to tests</Link>
    </div>
  );
}
