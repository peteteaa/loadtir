import { useEffect, useRef } from "react";
import { getConfig } from "../config";

interface TurnstileApi {
  render(el: HTMLElement, opts: Record<string, unknown>): string;
  remove(id: string): void;
}
declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
let loading: Promise<void> | null = null;

function loadScript(): Promise<void> {
  if (window.turnstile) return Promise.resolve();
  loading ??= new Promise<void>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = SRC;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      loading = null;
      reject(new Error("Could not load the Turnstile script"));
    };
    document.head.appendChild(s);
  });
  return loading;
}

export const getTurnstileSiteKey = () => getConfig().turnstileSiteKey;

/** Renders the widget explicitly. Calls onToken(null) when the token expires or errors. */
export function Turnstile({ onToken, onError }: { onToken: (t: string | null) => void; onError: (m: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const cb = useRef({ onToken, onError });
  cb.current = { onToken, onError };
  const siteKey = getTurnstileSiteKey();
  useEffect(() => {
    if (!siteKey) return;
    let id: string | null = null;
    let cancelled = false;
    loadScript().then(
      () => {
        if (cancelled || !box.current || !window.turnstile) return;
        id = window.turnstile.render(box.current, {
          sitekey: siteKey,
          callback: (t: string) => cb.current.onToken(t),
          "expired-callback": () => cb.current.onToken(null),
          "error-callback": () => {
            cb.current.onToken(null);
            cb.current.onError("The human check failed. Reload and try again.");
          },
        });
      },
      (e: Error) => cb.current.onError(e.message),
    );
    return () => {
      cancelled = true;
      if (id && window.turnstile) window.turnstile.remove(id);
    };
  }, [siteKey]);
  if (!siteKey) return null;
  return <div ref={box} />;
}
