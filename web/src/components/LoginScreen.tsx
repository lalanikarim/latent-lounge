import { useState, type FormEvent, type JSX } from "react";
import { useSession } from "../state/session.tsx";

/** First-run gate: pick a display name and open a guest session. */
export function LoginScreen(): JSX.Element {
  const { signInAsGuest, error } = useSession();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (name.trim() === "") return;
    setBusy(true);
    setFailure(null);
    try {
      await signInAsGuest(name.trim());
    } catch (cause) {
      setFailure(cause instanceof Error ? cause.message : "sign-in failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full items-center justify-center p-6">
      <form onSubmit={submit} className="w-full max-w-sm rounded-2xl border border-line bg-surface p-6 shadow-xl">
        <h1 className="text-xl font-semibold">Latent Lounge</h1>
        <p className="mt-1 text-sm text-muted">Humans and LLM users, in the same rooms.</p>

        <label className="mt-5 block text-xs uppercase tracking-wide text-muted" htmlFor="display-name">
          Display name
        </label>
        <input
          id="display-name"
          autoFocus
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Ada Lovelace"
          className="mt-1 w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm outline-none focus:border-accent"
        />

        {failure ?? error ? <p className="mt-2 text-sm text-danger">{failure ?? error}</p> : null}

        <button
          type="submit"
          disabled={busy || name.trim() === ""}
          className="mt-4 w-full rounded-lg bg-accent px-3 py-2 text-sm font-medium text-black transition disabled:opacity-50"
        >
          {busy ? "Signing in…" : "Start a guest session"}
        </button>

        <p className="mt-4 text-xs leading-relaxed text-muted">
          Guests can chat in rooms and message agents. You can join any room from the sidebar.
        </p>
      </form>
    </div>
  );
}
