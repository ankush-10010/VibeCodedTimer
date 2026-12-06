export const DEFAULT_CLOUD_QUERY_TIMEOUT_MS = 5000;

/**
 * Runs a single point-in-time Convex query using watchQuery with immediate unsubscribe
 * and a cancellable timeout, preventing long-lived reactive subscriptions.
 */
export function createCancellableConvexQuery(
  convex,
  queryRef,
  args,
  timeoutMs = DEFAULT_CLOUD_QUERY_TIMEOUT_MS
) {
  let settled = false;
  let timeoutId = null;
  let unsubscribe = null;
  let rejectRef = null;

  const cleanup = () => {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    if (typeof unsubscribe === 'function') {
      const unsub = unsubscribe;
      unsubscribe = null;
      try {
        unsub();
      } catch {
        // Ignore unsubscribe errors on closed clients
      }
    }
  };

  const promise = new Promise((resolve, reject) => {
    rejectRef = reject;

    const finishResolve = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    timeoutId = setTimeout(() => {
      finishReject(new Error('Convex query timed out'));
    }, timeoutMs);

    if (typeof convex?.watchQuery === 'function') {
      try {
        const watch = convex.watchQuery(queryRef, args);
        const existingResult = watch.localQueryResult();
        if (existingResult !== undefined) {
          finishResolve(existingResult);
          return;
        }
        unsubscribe = watch.onUpdate(() => {
          try {
            const result = watch.localQueryResult();
            if (result !== undefined) {
              finishResolve(result);
            }
          } catch (err) {
            finishReject(err);
          }
        });
      } catch (err) {
        finishReject(err);
      }
    } else if (typeof convex?.query === 'function') {
      Promise.resolve(convex.query(queryRef, args)).then(finishResolve, finishReject);
    } else {
      finishReject(new Error('Convex client unavailable'));
    }
  });

  const cancel = () => {
    if (settled) return;
    settled = true;
    cleanup();
    if (rejectRef) {
      rejectRef(new Error('Convex query cancelled'));
    }
  };

  return { promise, cancel };
}

/**
 * Wraps any Promise in a cancellable timeout guard.
 */
export function createCancellableTimeout(promise, timeoutMs, label = 'Request') {
  let settled = false;
  let timeoutId = null;
  let rejectRef = null;

  const cleanup = () => {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
  };

  const wrappedPromise = new Promise((resolve, reject) => {
    rejectRef = reject;

    const finishResolve = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    timeoutId = setTimeout(() => {
      finishReject(new Error(`${label} timed out`));
    }, timeoutMs);

    Promise.resolve(promise).then(finishResolve, finishReject);
  });

  const cancel = () => {
    if (settled) return;
    settled = true;
    cleanup();
    if (rejectRef) {
      rejectRef(new Error(`${label} cancelled`));
    }
  };

  return { promise: wrappedPromise, cancel };
}
