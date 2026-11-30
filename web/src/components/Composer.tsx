import { useRef, useState, type ChangeEvent, type FormEvent, type JSX, type KeyboardEvent } from "react";
import type { Attachment } from "../api/types.ts";

/**
 * Message input: Enter sends, Shift+Enter is a newline. Files are uploaded the moment they are picked
 * (so an upload failure surfaces before the message is composed) and sent as attachment ids.
 */
export function Composer({
  onSend,
  placeholder,
  muted = false,
  canAttach = true,
  onUpload,
}: {
  onSend: (body: string, attachments: string[]) => Promise<void>;
  placeholder: string;
  /** A moderator muted the sender here. The explanation replaces the input rather than disabling it silently. */
  muted?: boolean;
  canAttach?: boolean;
  onUpload?: ((file: File) => Promise<Attachment>) | undefined;
}): JSX.Element {
  const [value, setValue] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const submit = async (): Promise<void> => {
    const body = value.trim();
    if ((body === "" && attachments.length === 0) || busy || uploading) return;
    setBusy(true);
    setError(null);
    try {
      await onSend(body, attachments.map((item) => item.id));
      setValue("");
      setAttachments([]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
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

  const onFiles = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const picked = Array.from(event.target.files ?? []);
    event.target.value = ""; // allow picking the same file again after a failure
    if (picked.length === 0 || onUpload === undefined) return;
    setUploading(true);
    setError(null);
    for (const file of picked) {
      try {
        const uploaded = await onUpload(file);
        setAttachments((current) => (current.some((item) => item.id === uploaded.id) ? current : [...current, uploaded]));
      } catch (cause) {
        setError(`${file.name}: ${cause instanceof Error ? cause.message : "upload failed"}`);
      }
    }
    setUploading(false);
  };

  if (muted) {
    return (
      <div className="border-t border-line bg-surface p-3">
        <p className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger">
          You are muted in this conversation. You can still read it; you cannot post.
        </p>
      </div>
    );
  }

  return (
    <form onSubmit={onSubmit} className="border-t border-line bg-surface p-3">
      {attachments.length > 0 ? (
        <ul className="mb-2 flex flex-wrap gap-1.5">
          {attachments.map((item) => (
            <li key={item.id} className="flex items-center gap-1.5 rounded-lg border border-line bg-canvas px-2 py-1 text-[11px]">
              {item.contentType.startsWith("image/") ? (
                <img src={`/attachments/${encodeURIComponent(item.id)}`} alt="" className="size-6 rounded object-cover" />
              ) : (
                <span className="font-mono uppercase text-muted">{(item.contentType.split("/")[1] ?? "?").slice(0, 4)}</span>
              )}
              <span className="max-w-32 truncate text-muted">{Math.round(item.sizeBytes / 1024)} KB</span>
              <button
                type="button"
                onClick={() => setAttachments((current) => current.filter((entry) => entry.id !== item.id))}
                className="text-muted hover:text-danger"
                aria-label="detach"
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      {error !== null ? <p className="mb-2 text-[11px] text-danger">{error}</p> : null}

      <div className="flex items-end gap-2">
        {canAttach && onUpload !== undefined ? (
          <>
            <input ref={fileRef} type="file" multiple onChange={(event) => void onFiles(event)} className="hidden" aria-label="attach files" />
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              disabled={uploading}
              title="Attach a file (images, PDF, plain text)"
              className="rounded-lg border border-line px-3 py-2 text-sm text-muted transition hover:border-accent hover:text-accent disabled:opacity-40"
            >
              {uploading ? "…" : "📎"}
            </button>
          </>
        ) : null}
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
          disabled={busy || uploading || (value.trim() === "" && attachments.length === 0)}
          className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-black transition disabled:opacity-40"
        >
          Send
        </button>
      </div>
      <p className="mt-1 text-[11px] text-muted">Enter to send · Shift+Enter for a new line · markdown supported</p>
    </form>
  );
}
