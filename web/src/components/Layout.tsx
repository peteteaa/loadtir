import { useState } from "react";
import { Navigate, NavLink, Link, Outlet, useNavigate } from "react-router";
import { auth } from "../auth";
import { useUser } from "../lib/useUser";

export function RequireAuth() {
  const user = useUser();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  if (!user) return <Navigate to="/signin" replace />;
  return (
    <div className="app">
      <header className="topbar">
        <Link to="/" className="brand">LoadTester</Link>
        <nav className="nav" aria-label="Main">
          <NavLink to="/" end><span className="lbl"><span aria-hidden="true">{"✎\uFE0E"}</span>Tests</span></NavLink>
          <NavLink to="/targets"><span className="lbl"><span aria-hidden="true">{"⚑\uFE0E"}</span>Targets</span></NavLink>
        </nav>
        <span className="user">{user.email}</span>
        <button
          className="signout"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            await auth.signOut();
            navigate("/signin", { replace: true });
          }}
        >
          Sign out
        </button>
      </header>
      <main>
        <Outlet />
      </main>
    </div>
  );
}
