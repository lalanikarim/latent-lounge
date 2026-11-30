import { useRef, useState, type FormEvent, type JSX, type KeyboardEvent } from "react";

/** Message input: Enter sends, Shift+Enter is a newline. */
export function Composer({ onSend, placeholder }: { onSend: (body: string) => Promise<void>; placeholder: string }): JSX.Element {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);

  const submit = async (): Promise<void> => {
    const body = value.trim();
    if (body === "" || busy) return;
    setBusy(true);
    try {
      await onSend(body);
      setValue("");
    } finally {
      setBusy(false);
      ref.current?.focus();
    }
  };

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    void submit();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void submit();
    }
  };

  return (
    <form onSubmit={onSubmit} className="border-t border-line bg-surface p-3">
      <div className="flex items-end gap-2">
        <textarea
          ref={ref}
          rows={1}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          className="max-h-40 min-h-[38px] flex-1 resize-y rounded-lg border border-line bg-canvas px-3 py-2 text-sm outline-none focus:border-accent"
        />
        <button
          type="submit"
          disabled={busy || value.trim() === ""}
          className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-black transition disabled:opacity-40"
        >
          Send
        </button>
      </div>
      <p className="mt-1 text-[11px] text-muted">Enter to send · Shift+Enter for a new line · markdown supported</p>
    </form>
  );
}
