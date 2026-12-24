import type { Attributes } from "../otel.js";

/** Stop waiting immediately, even when a native call has already started. */
export function waitForSearch<T>(work: Promise<T>, signal?: AbortSignal, onAbort?: () => void): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      onAbort?.();
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    work.then(
      value => { signal.removeEventListener("abort", abort); resolve(value); },
      error => { signal.removeEventListener("abort", abort); reject(error); },
    );
  });
}

/** When a worker query was sent, started and how long it ran, for its span. Worker and main thread share the wall clock. */
export function workerTimes(sentAt: number, msg: { startedAt: number; ranMs: number }): Attributes {
  return { "agentfs.search.queue_ms": Math.max(0, msg.startedAt - sentAt), "agentfs.search.scan_ms": msg.ranMs };
}

/** A cancel message would sit behind the very job we want the worker to skip. */
export async function workerSearch<T>(
  signal: AbortSignal | undefined,
  submit: (cancelled?: Int32Array) => Promise<T>,
  remove: () => void,
): Promise<T> {
  signal?.throwIfAborted();
  const flag = signal ? new Int32Array(new SharedArrayBuffer(4)) : undefined;
  try {
    return await waitForSearch(submit(flag), signal, () => Atomics.store(flag!, 0, 1));
  } finally {
    remove();
  }
}
