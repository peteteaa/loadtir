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
    <>
      <header className="topbar">
        <div className="topbar-inner">
          <Link to="/" className="brand">LoadTester</Link>
          <nav className="nav" aria-label="Main">
            <NavLink to="/" end>Tests</NavLink>
            <NavLink to="/targets">Targets</NavLink>
          </nav>
          <span className="spacer" />
          <span className="user">{user.email}</span>
          <button
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await auth.signOut();
              navigate("/signin", { replace: true });
            }}
          >
            Sign out
          </button>
        </div>
      </header>
      <main>
        <Outlet />
      </main>
    </>
  );
}
