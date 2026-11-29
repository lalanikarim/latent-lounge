// In-process fan-out for newly appended messages. SSE handlers subscribe here after their
// catch-up read; correctness comes from the cursor filter, not from perfect timing.
import type { Message } from "../store/index.ts";

export type BusListener = (message: Message) => void;

export class MessageBus {
  #listeners = new Set<BusListener>();

  publish(message: Message): void {
    for (const listener of this.#listeners) {
      // A slow or broken subscriber must not break message posting, and must not block others.
      try {
        listener(message);
      } catch {
        this.#listeners.delete(listener);
      }
    }
  }

  subscribe(listener: BusListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  get size(): number {
    return this.#listeners.size;
  }
}
