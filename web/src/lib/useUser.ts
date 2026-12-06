import { useEffect, useState } from "react";
import { auth, type AuthUser } from "../auth";

export function useUser(): AuthUser | null {
  const [user, setUser] = useState<AuthUser | null>(() => auth.getUser());
  useEffect(() => auth.subscribe(() => setUser(auth.getUser())), []);
  return user;
}
