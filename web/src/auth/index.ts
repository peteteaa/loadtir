import { getConfig } from "../config";
import { cognitoAuth } from "./cognito";
import type { Auth, AuthUser } from "./types";

export type { Auth, AuthUser } from "./types";
export { SESSION_EXPIRED, SessionExpiredError } from "./types";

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
    googleEnabled: false,
    async signInWithGoogle() {
      set(demo);
    },
    async handleCallback() {
      return "/";
    },
    clearSession() {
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

let impl: Auth | null = null;
function current(): Auth {
  if (!impl) {
    const c = getConfig().auth;
    impl = c.mode === "cognito" ? cognitoAuth(c) : mockAuth();
  }
  return impl;
}

/** Delegates to the implementation chosen by the runtime config (created on first use, after initConfig). */
export const auth: Auth = {
  get googleEnabled() {
    return current().googleEnabled;
  },
  getUser: () => current().getUser(),
  signIn: () => current().signIn(),
  signUp: () => current().signUp(),
  signInWithGoogle: () => current().signInWithGoogle(),
  signOut: () => current().signOut(),
  getIdToken: (o) => current().getIdToken(o),
  handleCallback: (s) => current().handleCallback(s),
  clearSession: () => current().clearSession(),
  subscribe: (fn) => current().subscribe(fn),
};
