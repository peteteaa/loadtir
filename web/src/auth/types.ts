export interface AuthUser {
  sub: string;
  email: string;
}

export interface Auth {
  getUser(): AuthUser | null;
  signIn(): Promise<void>;
  signUp(): Promise<void>;
  signInWithGoogle(): Promise<void>;
  googleEnabled: boolean;
  signOut(): Promise<void>;
  getIdToken(opts?: { forceRefresh?: boolean }): Promise<string>;
  /**
   * Completes the OAuth redirect on /auth/callback. Resolves to the path to navigate to, or null
   * when a new redirect was started (the automatic Google retry). Rejects with a displayable Error.
   */
  handleCallback(search: string): Promise<string | null>;
  /** Drops the local session without redirecting (used when the API rejects the token twice). */
  clearSession(): void;
  /** Subscribe to sign-in/out changes. Returns unsubscribe. */
  subscribe(fn: () => void): () => void;
}

export const SESSION_EXPIRED = "Your session expired, sign in again";
export class SessionExpiredError extends Error {
  constructor() {
    super(SESSION_EXPIRED);
    this.name = "SessionExpiredError";
  }
}
