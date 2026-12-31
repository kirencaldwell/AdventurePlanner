// Whether the device is online, and (online, not in offline mode) how many
// edits couldn't be sent for lack of a connection, so the app can say so.

import { useEffect, useState, useSyncExternalStore } from 'react';

type Source = 'trips';

const counts: Record<Source, number> = { trips: 0 };
let total = 0;
const listeners = new Set<() => void>();

export function reportPending(source: Source, count: number) {
  if (counts[source] === count) return;
  counts[source] = count;
  total = Object.values(counts).reduce((sum, value) => sum + value, 0);
  listeners.forEach(listener => listener());
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** Edits not yet on the server because the connection dropped (kept in memory, retried). */
export const usePendingCount = () => useSyncExternalStore(subscribe, () => total, () => 0);
export const getPendingCount = () => total;

/** navigator.onLine, kept current. */
export function useOnline() {
  const [online, setOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine !== false);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine !== false);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);
  return online;
}
