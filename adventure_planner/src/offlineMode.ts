// Offline mode, turned on by hand with "Set for offline".
//
// Online (the default), the app reads and writes Supabase directly and keeps
// nothing on the device, so edits from other devices and the Claude connector
// show up. "Set for offline" saves a copy of trips, gear and checklists on
// the device. While offline mode is on, nothing goes to or comes from
// Supabase: edits stay on the device. When the app sees it's back online, or
// that something changed online, it asks whether to "Set to online", which
// sends the edits (merging with what changed online). The person can say no.

import { useSyncExternalStore } from 'react';

const MODE_KEY = 'adventure-planner-offline-mode';

export type OfflinePrompt = null | 'back-online' | 'changed-online';

interface State {
  /** The user whose data is in offline mode, or null when online. */
  userId: string | null;
  /** Edits made in offline mode, not yet sent. */
  changes: number;
  /** Why the app is asking to go back online, if it is. */
  prompt: OfflinePrompt;
  /** True while saving the copy or sending changes. */
  busy: null | 'saving' | 'sending';
}

const readStoredUser = () => {
  try {
    return typeof window === 'undefined' ? null : window.localStorage.getItem(MODE_KEY);
  } catch {
    return null;
  }
};

let state: State = { userId: readStoredUser(), changes: 0, prompt: null, busy: null };
const listeners = new Set<() => void>();

function update(next: Partial<State>) {
  state = { ...state, ...next };
  listeners.forEach(listener => listener());
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export const useOfflineState = () => useSyncExternalStore(subscribe, () => state, () => state);

/** True while `userId`'s data is in offline mode. */
export const isOfflineMode = (userId?: string | null) => Boolean(userId && state.userId === userId);
export const getOfflineUserId = () => state.userId;
export const useOfflineMode = (userId?: string | null) =>
  useSyncExternalStore(subscribe, () => isOfflineMode(userId), () => false);

export function setOfflineModeUser(userId: string | null) {
  try {
    if (userId) window.localStorage.setItem(MODE_KEY, userId);
    else window.localStorage.removeItem(MODE_KEY);
  } catch {
    // Storage unavailable: offline mode lasts until the page is closed.
  }
  update({ userId, prompt: null, changes: userId ? state.changes : 0 });
}

export const setOfflinePrompt = (prompt: OfflinePrompt) => {
  if (state.prompt !== prompt) update({ prompt });
};
export const setOfflineBusy = (busy: State['busy']) => update({ busy });

// Each part of the app reports how many of its edits are waiting.
const counts: Record<string, number> = {};
export function reportOfflineChanges(source: 'trips' | 'gear' | 'checklists' | 'checklist-actions', count: number) {
  if (counts[source] === count) return;
  counts[source] = count;
  update({ changes: Object.values(counts).reduce((sum, value) => sum + value, 0) });
}
export const getOfflineChangeCount = () => state.changes;

// The app registers what the buttons do (App.tsx).
export interface OfflineActions {
  setForOffline: () => Promise<void>;
  setToOnline: () => Promise<void>;
  discardOfflineChanges: () => Promise<void>;
}
let actions: OfflineActions | null = null;
export const registerOfflineActions = (next: OfflineActions | null) => { actions = next; };
export const offlineActions = {
  setForOffline: () => actions?.setForOffline(),
  setToOnline: () => actions?.setToOnline(),
  discardOfflineChanges: () => actions?.discardOfflineChanges(),
};

// A tick that goes up when the app should re-read Supabase in online mode:
// when the page comes back into view, and every minute while it's open, so
// edits made elsewhere (like the Claude connector) show up.
let refreshTick = 0;
const refreshListeners = new Set<() => void>();
export function bumpServerRefresh() {
  refreshTick += 1;
  refreshListeners.forEach(listener => listener());
}
export const useServerRefreshTick = () => useSyncExternalStore(
  listener => {
    refreshListeners.add(listener);
    return () => { refreshListeners.delete(listener); };
  },
  () => refreshTick,
  () => 0,
);

if (typeof window !== 'undefined') {
  let lastBump = 0;
  const bump = () => {
    if (document.visibilityState !== 'visible' || Date.now() - lastBump < 5000) return;
    lastBump = Date.now();
    bumpServerRefresh();
  };
  document.addEventListener('visibilitychange', bump);
  window.addEventListener('focus', bump);
  window.addEventListener('online', bump);
  setInterval(bump, 60000);
}
