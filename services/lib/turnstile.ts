import { AppError } from "./app-errors";

const VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export async function verifyTurnstile(token: unknown, secret: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  if (typeof token !== "string" || token === "" || token.length > 2048) {
    throw new AppError(400, "Turnstile token missing or invalid");
  }
  const res = await fetchImpl(VERIFY_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ secret, response: token }).toString(),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) return false;
  const json = (await res.json().catch(() => null)) as { success?: unknown } | null;
  return json?.success === true;
}
