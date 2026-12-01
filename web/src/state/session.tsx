// Session identity for the client: a guest cookie session plus optional admin credentials held in
// sessionStorage. The admin token is never sent on chat calls — only on admin endpoints, where the
// server resolves it to the admin participant.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { ApiError, createApiClient, type ApiClient } from "../api/client.ts";
import type { Participant } from "../api/types.ts";

const ADMIN_TOKEN_KEY = "latentlounge.adminToken";

type SessionValue = {
  api: ApiClient;
  me: Participant | null;
  ready: boolean;
  error: string | null;
  adminEnabled: boolean;
  setAdminToken: (token: string | undefined) => void;
  signInAsGuest: (displayName: string) => Promise<void>;
  signOut: () => Promise<void>;
};

const SessionContext = createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }): ReactNode {
  const [adminToken, setToken] = useState<string | undefined>(() => sessionStorage.getItem(ADMIN_TOKEN_KEY) ?? undefined);
  const api = useMemo(() => createApiClient({ adminToken: () => sessionStorage.getItem(ADMIN_TOKEN_KEY) ?? undefined }), []);

  const [me, setMe] = useState<Participant | null>(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // `/session` answers 200 with a null participant for anonymous visitors, so a failure here means
  // the server is unreachable or the session was revoked — never "not signed in yet".
  const refresh = useCallback(async () => {
    try {
      const session = await api.session();
      setMe(session.participant);
      setError(null);
    } catch (cause) {
      setMe(null);
      if (!(cause instanceof ApiError) || (cause.status !== 401 && cause.status !== 403)) setError(cause instanceof Error ? cause.message : "session check failed");
    } finally {
      setReady(true);
    }
  }, [api]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const value = useMemo<SessionValue>(
    () => ({
      api,
      me,
      ready,
      error,
      adminEnabled: adminToken !== undefined && adminToken !== "",
      setAdminToken: (token) => {
        setToken(token);
        if (token) sessionStorage.setItem(ADMIN_TOKEN_KEY, token);
        else sessionStorage.removeItem(ADMIN_TOKEN_KEY);
        // The admin bearer changes who `/session` reports, so re-read identity after toggling.
        void refresh();
      },
      signInAsGuest: async (displayName) => {
        const participant = await api.guestSession(displayName);
        setMe(participant);
        setError(null);
      },
      signOut: async () => {
        await api.endSession();
        setMe(null);
      },
    }),
    [api, me, ready, error, adminToken, refresh],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession must be used inside SessionProvider");
  return value;
}
