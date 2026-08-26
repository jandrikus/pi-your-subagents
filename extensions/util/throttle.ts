/** Trailing-edge throttle: runs `fn` at most once per `ms`, never dropping the last call. */
export function throttle(fn: () => void, ms: number): { (): void; flush(): void; cancel(): void } {
  let lastCall = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const invoke = () => {
    lastCall = Date.now();
    timer = undefined;
    fn();
  };

  const throttled = () => {
    const remaining = ms - (Date.now() - lastCall);
    if (remaining <= 0) {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      invoke();
    } else if (!timer) {
      timer = setTimeout(invoke, remaining);
    }
  };

  throttled.flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    invoke();
  };

  throttled.cancel = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  return throttled;
}

/** Promise that resolves after `ms`, or rejects when `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new Error("Aborted"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
