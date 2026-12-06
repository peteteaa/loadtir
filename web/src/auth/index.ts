export interface AuthUser {
  sub: string;
  email: string;
}

export interface Auth {
  getUser(): AuthUser | null;
  signIn(): Promise<void>;
  signUp(): Promise<void>;
  signOut(): Promise<void>;
  getIdToken(): Promise<string>;
  /** Subscribe to sign-in/out changes. Returns unsubscribe. */
  subscribe(fn: () => void): () => void;
}

const KEY = "lt.mockUser";
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((f) => f());

function mockAuth(): Auth {
  const set = (user: AuthUser) => {
    localStorage.setItem(KEY, JSON.stringify(user));
    emit();
  };
  const demo: AuthUser = { sub: "mock-user-1", email: "demo@example.com" };
  return {
    getUser() {
      try {
        const raw = localStorage.getItem(KEY);
        return raw ? (JSON.parse(raw) as AuthUser) : null;
      } catch {
        return null;
      }
    },
    async signIn() {
      set(demo);
    },
    async signUp() {
      set(demo);
    },
    async signOut() {
      localStorage.removeItem(KEY);
      emit();
    },
    async getIdToken() {
      return "mock-id-token";
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
  };
}

// TODO(phase 3): when VITE_AUTH === "cognito", return an implementation backed by the Cognito
// managed login (PKCE redirect flow). signIn/signUp redirect to the hosted UI; getIdToken returns a
// fresh ID token (refreshing if needed). Keep this interface unchanged.
export const auth: Auth = mockAuth();
