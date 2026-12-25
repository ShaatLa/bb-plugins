/** Fake-timer-compatible `node:timers/promises` `setTimeout` replacement for simulation tests. */
export function abortableSetTimeout(ms: number, _value: unknown, options: { signal: AbortSignal }) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { options.signal.removeEventListener("abort", abort); resolve(); }, ms);
    const abort = () => { clearTimeout(timer); reject(options.signal.reason); };
    options.signal.addEventListener("abort", abort, { once: true });
    if (options.signal.aborted) abort();
  });
}
