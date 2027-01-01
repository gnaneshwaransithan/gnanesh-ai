export const DEFAULT_REQUEST_TIMEOUT_MS = 30000;

/**
 * Fetch wrapper that composes caller AbortSignal with an internal timeout AbortController.
 * - Preserves `AbortError` when the caller cancels.
 * - Throws a distinguishable `TimeoutError` (`code: 'REQUEST_TIMEOUT'`) when timeout expires.
 * - Always cleans up timers and abort event listeners.
 */
export async function fetchWithTimeout(
  url,
  options = {},
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  fetchImpl = globalThis.fetch
) {
  const callerSignal = options.signal || null;
  if (callerSignal?.aborted) {
    const cancelErr = new Error('Request was cancelled.');
    cancelErr.name = 'AbortError';
    cancelErr.code = 'REQUEST_CANCELLED';
    throw cancelErr;
  }

  let timeoutId = null;
  let timedOut = false;
  let internalController = null;
  let onCallerAbort = null;
  let effectiveSignal = callerSignal || undefined;

  if (typeof AbortController !== 'undefined') {
    internalController = new AbortController();
    effectiveSignal = internalController.signal;

    if (callerSignal) {
      onCallerAbort = () => {
        internalController.abort(callerSignal.reason);
      };
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }

    if (Number(timeoutMs) > 0) {
      timeoutId = setTimeout(() => {
        timedOut = true;
        const tErr = new Error('Request timed out.');
        tErr.name = 'TimeoutError';
        internalController.abort(tErr);
      }, Number(timeoutMs));
    }
  }

  try {
    return await fetchImpl(url, { ...options, signal: effectiveSignal });
  } catch (networkErr) {
    if (callerSignal?.aborted) {
      const cancelErr = new Error('Request was cancelled.');
      cancelErr.name = 'AbortError';
      cancelErr.code = 'REQUEST_CANCELLED';
      throw cancelErr;
    }
    if (timedOut || networkErr?.name === 'TimeoutError') {
      const timeoutErr = new Error(
        'Request timed out. Please check your internet connection and try again.'
      );
      timeoutErr.name = 'TimeoutError';
      timeoutErr.code = 'REQUEST_TIMEOUT';
      throw timeoutErr;
    }
    if (networkErr?.name === 'AbortError') {
      const cancelErr = new Error('Request was cancelled.');
      cancelErr.name = 'AbortError';
      cancelErr.code = 'REQUEST_CANCELLED';
      throw cancelErr;
    }
    const err = new Error(
      typeof navigator !== 'undefined' && navigator.onLine === false
        ? 'No internet connection. Please reconnect and try again.'
        : 'Unable to reach the server. Please check your connection and try again.'
    );
    err.code = 'NETWORK_ERROR';
    throw err;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (callerSignal && onCallerAbort) {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }
}
