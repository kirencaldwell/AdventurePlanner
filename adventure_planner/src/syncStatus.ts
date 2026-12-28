// Whether the device is online, and how many edits are waiting to be sent,
// so the app can say so. Each part of the app reports its own count.

import { useEffect, useState, useSyncExternalStore } from 'react';

type Source = 'trips' | 'gear' | 'checklists' | 'checklist-actions';

const counts: Record<Source, number> = { trips: 0, gear: 0, checklists: 0, 'checklist-actions': 0 };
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

/** Edits saved on this device and not yet on the server. */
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

/**
 * A number that goes up every `intervalMs` while `active`, used as an effect
 * dependency to retry sends when the device says it's online but requests
 * still fail (weak signal, captive portal).
 */
export function useRetryTick(active: boolean, intervalMs = 30000) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setTick(value => value + 1), intervalMs);
    return () => clearInterval(id);
  }, [active, intervalMs]);
  return tick;
}
