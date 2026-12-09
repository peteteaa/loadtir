import { useEffect, useState } from "react";
import { isRouteErrorResponse, useRouteError } from "react-router";
import { Doodle } from "./doodles";
import { Spinner } from "./ui";

// A page's code is a separate file loaded on demand. It fails to load when the dev server restarted
// or a deploy replaced the hashed files under an open tab; a reload fixes both.
const CHUNK = /dynamically imported module|Importing a module script failed|Unable to preload CSS/i;
const KEY = "lt.chunkReload";
let reloadStarted = false;

export function isChunkError(e: unknown): boolean {
  return e instanceof Error && CHUNK.test(e.message);
}

/** Reload at most once every 10 s, so a chunk that is really gone shows the card instead of looping. */
function claimReload(): boolean {
  try {
    if (Date.now() - Number(sessionStorage.getItem(KEY) ?? 0) < 10_000) return false;
    sessionStorage.setItem(KEY, String(Date.now()));
    return true;
  } catch {
    return false;
  }
}

/** Route errorElement. `page` wraps it in <main> where no layout supplies one. */
export function RouteError({ page = false }: { page?: boolean }) {
  const error = useRouteError();
  const chunk = isChunkError(error);
  const [reloading, setReloading] = useState(chunk);

  useEffect(() => {
    if (!chunk || reloadStarted) return;
    if (claimReload()) {
      reloadStarted = true;
      location.reload();
    } else setReloading(false);
  }, [chunk]);

  const message = isRouteErrorResponse(error)
    ? `${error.status} ${error.statusText}`
    : error instanceof Error ? error.message : String(error);

  const body = reloading ? (
    <Spinner label="Reloading…" />
  ) : (
    <div className="card empty" role="alert">
      <Doodle kind="panic" />
      <h1>{chunk ? "This page didn't load" : "Something broke"}</h1>
      <p>{chunk ? "The app was probably updated while this tab was open. Reload to get the latest version." : "This page hit an error it couldn't recover from."}</p>
      {!chunk && <p className="small mono error-detail">{message}</p>}
      <div className="row error-actions">
        <button className="primary" onClick={() => location.reload()}>Reload</button>
        <a className="btn" href="/">Back to tests</a>
      </div>
    </div>
  );
  return page ? <main>{body}</main> : body;
}
