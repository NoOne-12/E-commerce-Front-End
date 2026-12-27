import { useCallback, useEffect, useRef, useState } from 'react';

export interface DebouncedValueControls<T> {
  debouncedValue: T;
  cancel: () => void;
  reset: (nextValue: T) => void;
}

/**
 * Debounces a value by `delayMs` with explicit `cancel` and `reset` controls
 * so external navigation (e.g. Browser Back/Forward) never replays stale timers.
 */
export function useDebouncedValue<T>(
  value: T,
  delayMs: number = 300,
): DebouncedValueControls<T> {
  const [debouncedValue, setDebouncedValue] = useState<T>(value);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const reset = useCallback(
    (nextValue: T) => {
      cancel();
      setDebouncedValue(nextValue);
    },
    [cancel],
  );

  useEffect(() => {
    cancel();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setDebouncedValue(value);
    }, delayMs);

    return cancel;
  }, [value, delayMs, cancel]);

  return { debouncedValue, cancel, reset };
}

export interface DebouncedCallbackControls<Args extends unknown[]> {
  schedule: (...args: Args) => void;
  flush: (...args: Args) => void;
  cancel: () => void;
}

/**
 * Schedules a debounced callback with explicit `flush` (e.g. Enter submit)
 * and `cancel` (e.g. Back/Forward or Clear All) controls.
 */
export function useDebouncedCallback<Args extends unknown[]>(
  callback: (...args: Args) => void,
  delayMs: number = 300,
): DebouncedCallbackControls<Args> {
  const callbackRef = useRef(callback);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    callbackRef.current = callback;
  }, [callback]);

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const schedule = useCallback(
    (...args: Args) => {
      cancel();
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        callbackRef.current(...args);
      }, delayMs);
    },
    [cancel, delayMs],
  );

  const flush = useCallback(
    (...args: Args) => {
      cancel();
      callbackRef.current(...args);
    },
    [cancel],
  );

  useEffect(() => cancel, [cancel]);

  return { schedule, flush, cancel };
}
