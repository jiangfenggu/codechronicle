import { AsyncLocalStorage } from "node:async_hooks";

// Task-local cancellation reaches Git, command adapters, validation and HTTP calls.
const active = new AsyncLocalStorage<AbortSignal>();
export const taskSignal = (): AbortSignal | undefined => active.getStore();
export function withCancellation<T>(signal: AbortSignal, action: () => Promise<T>): Promise<T> {
  return active.run(signal, action);
}
