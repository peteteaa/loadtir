import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, Outlet, RouterProvider } from "react-router";
import { RequireAuth } from "./components/Layout";
import { captureOutgoingPages, PixelTransition } from "./components/PixelTransition";
import { RouteError } from "./components/RouteError";
import { Spinner } from "./components/ui";
import { initConfig } from "./config";
import "@fontsource/redaction-50/400.css";
import "./styles.css";

const page = (load: () => Promise<Record<string, unknown>>, name: string) => {
  const C = lazy(() => load().then((m) => ({ default: m[name] as React.ComponentType })));
  return (
    <Suspense fallback={<Spinner label="Loading…" />}>
      <C />
    </Suspense>
  );
};

// Root route: the pixel transition stays mounted across every page, sign-in included.
function Root() {
  return (
    <>
      <PixelTransition />
      <Outlet />
    </>
  );
}

const router = createBrowserRouter([
  {
    element: <Root />,
    errorElement: <RouteError page />,
    children: [
      { path: "/auth/callback", element: page(() => import("./pages/AuthCallback"), "AuthCallbackPage") },
      { path: "/signin", element: page(() => import("./pages/SignIn"), "SignInPage") },
      {
        element: <RequireAuth />,
        children: [
          {
            // Pathless: a page error renders inside the app layout, so the header stays.
            errorElement: <RouteError />,
            children: [
              { index: true, element: page(() => import("./pages/Tests"), "TestsPage") },
              { path: "targets", element: page(() => import("./pages/Targets"), "TargetsPage") },
              { path: "tests/new", element: page(() => import("./pages/NewTest"), "NewTestPage") },
              { path: "tests/:id", element: page(() => import("./pages/Test"), "TestPage") },
              { path: "runs/:id", element: page(() => import("./pages/Run"), "RunPage") },
              { path: "*", element: page(() => import("./pages/NotFound"), "NotFoundPage") },
            ],
          },
        ],
      },
    ],
  },
]);
captureOutgoingPages(router); // copies each outgoing page so the pixel transition can break it up

function render(node: React.ReactNode) {
  createRoot(document.getElementById("root")!).render(<StrictMode>{node}</StrictMode>);
}

initConfig().then(
  () => render(<RouterProvider router={router} />),
  (e: unknown) => render(<main><div className="alert error" role="alert">{e instanceof Error ? e.message : String(e)}</div></main>),
);
