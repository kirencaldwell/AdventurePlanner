// Offline support for trip checklists: a copy of each trip's linked
// checklists, check marks and assignments, and a queue of the actions (ticks, assignments, roles, links,
// unlinks, deletes) made while offline, sent in order once back online.

import {
  deleteChecklist,
  linkChecklist,
  loadTripChecklistsForTrips,
  setChecklistItemsAssignees,
  setChecklistItemsChecked,
  setTripChecklistRole,
  unlinkChecklist,
} from './checklists';
import { roleKey } from './checklistPeople';
import { isNetworkError, isOnline, offlineGet, offlineKeys, offlineSet } from './offlineStore';
import { reportPending } from './syncStatus';
import { hasLiveSession } from './supabaseClient';
import type { Checklist, TripChecklist } from './types';

export type ChecklistAction =
  | { type: 'check'; tripId: string; checklistId: string; itemIds: string[]; checked: boolean }
  | { type: 'assign'; tripId: string; checklistId: string; itemIds: string[]; personIds: string[] | null }
  | { type: 'role'; tripId: string; role: string; personId: string | null }
  | { type: 'link'; tripId: string; checklist: Checklist }
  | { type: 'unlink'; tripId: string; checklistId: string }
  | { type: 'delete-checklist'; checklistId: string };

interface QueuedAction {
  action: ChecklistAction;
  /** Times the server refused it; dropped after a few (see MAX_ATTEMPTS). */
  attempts: number;
}

// A link can be refused until the checklist or trip it needs is saved, so a
// refused action waits for the next round before it's given up.
const MAX_ATTEMPTS = 5;

let currentUserId: string | null = null;
let outbox: QueuedAction[] = [];
let tripLinks: Record<string, TripChecklist[]> = {};
let ready: Promise<void> = Promise.resolve();
let flushing = false;
const linkListeners = new Set<(tripId: string) => void>();

const persistOutbox = () => {
  reportPending('checklist-actions', outbox.length);
  if (currentUserId) void offlineSet(offlineKeys.checklistOutbox(currentUserId), outbox);
};
const persistLinks = () => {
  if (currentUserId) void offlineSet(offlineKeys.tripChecklists(currentUserId), tripLinks);
};

/** Loads this user's stored checklist data. Call when the user changes. */
export function initChecklistOffline(userId: string | null) {
  if (userId === currentUserId) return ready;
  currentUserId = userId;
  outbox = [];
  tripLinks = {};
  reportPending('checklist-actions', 0);
  if (!userId) return (ready = Promise.resolve());
  ready = (async () => {
    const [storedOutbox, storedLinks] = await Promise.all([
      offlineGet<QueuedAction[]>(offlineKeys.checklistOutbox(userId)),
      offlineGet<Record<string, TripChecklist[]>>(offlineKeys.tripChecklists(userId)),
    ]);
    if (currentUserId !== userId) return;
    outbox = Array.isArray(storedOutbox) ? storedOutbox : [];
    tripLinks = storedLinks && typeof storedLinks === 'object' ? storedLinks : {};
    reportPending('checklist-actions', outbox.length);
  })();
  return ready;
}

/** Applies a local action to a trip's checklists. */
function applyAction(links: TripChecklist[], action: ChecklistAction): TripChecklist[] {
  switch (action.type) {
    case 'check':
      return links.map(link => {
        if (link.checklist.id !== action.checklistId) return link;
        const ids = new Set(link.checkedItemIds);
        action.itemIds.forEach(id => (action.checked ? ids.add(id) : ids.delete(id)));
        return { ...link, checkedItemIds: [...ids] };
      });
    case 'assign':
      return links.map(link => {
        if (link.checklist.id !== action.checklistId) return link;
        const assignments = { ...(link.assignments ?? {}) };
        action.itemIds.forEach(id => { if (action.personIds) assignments[id] = action.personIds; else delete assignments[id]; });
        return { ...link, assignments };
      });
    case 'role':
      return links.map(link => {
        const roles = { ...(link.roles ?? {}) };
        if (action.personId) roles[roleKey(action.role)] = action.personId;
        else delete roles[roleKey(action.role)];
        return { ...link, roles };
      });
    case 'link':
      return links.some(link => link.checklist.id === action.checklist.id)
        ? links
        : [...links, { checklist: action.checklist, checkedItemIds: [], roles: links.find(link => link.roles)?.roles }];
    case 'unlink':
      return links.filter(link => link.checklist.id !== action.checklistId);
    case 'delete-checklist':
      return links.filter(link => link.checklist.id !== action.checklistId);
  }
}

/** Server data with the actions still waiting to be sent applied on top. */
export function withPendingActions(tripId: string, links: TripChecklist[]) {
  return outbox.reduce((result, { action }) =>
    action.type === 'delete-checklist' || action.tripId === tripId ? applyAction(result, action) : result, links);
}

export async function getCachedTripChecklists(tripId: string) {
  await ready;
  return tripLinks[tripId];
}

export function cacheTripChecklists(tripId: string, links: TripChecklist[]) {
  tripLinks = { ...tripLinks, [tripId]: links };
  persistLinks();
}

/** All cached links as checklistId -> trip ids (for the Checklists page). */
export async function getCachedChecklistLinks() {
  await ready;
  const result = new Map<string, string[]>();
  for (const [tripId, links] of Object.entries(tripLinks)) {
    for (const link of links) result.set(link.checklist.id, [...(result.get(link.checklist.id) ?? []), tripId]);
  }
  return result;
}

/** Fetches and stores the checklists of every trip, so each opens offline. */
export async function prefetchTripChecklists(tripIds: string[]) {
  if (!currentUserId || tripIds.length === 0 || !isOnline()) return;
  await ready;
  if (!await hasLiveSession()) return;
  const { byTrip, error } = await loadTripChecklistsForTrips(tripIds);
  if (error) return;
  const next = { ...tripLinks };
  for (const tripId of tripIds) next[tripId] = withPendingActions(tripId, byTrip.get(tripId) ?? []);
  tripLinks = next;
  persistLinks();
  tripIds.forEach(tripId => linkListeners.forEach(listener => listener(tripId)));
}

/** Called when another part of the app refreshed a trip's stored checklists. */
export function onTripChecklistsCached(listener: (tripId: string) => void) {
  linkListeners.add(listener);
  return () => { linkListeners.delete(listener); };
}

/** Records an action made offline (or that failed for lack of a connection). */
export function queueChecklistAction(action: ChecklistAction) {
  outbox = [...outbox, { action, attempts: 0 }];
  if (action.type !== 'delete-checklist') {
    tripLinks = { ...tripLinks, [action.tripId]: applyAction(tripLinks[action.tripId] ?? [], action) };
  } else {
    tripLinks = Object.fromEntries(Object.entries(tripLinks).map(([tripId, links]) => [tripId, applyAction(links, action)]));
  }
  persistOutbox();
  persistLinks();
}

export const hasQueuedChecklistActions = () => outbox.length > 0;

async function send(action: ChecklistAction): Promise<{ error: unknown; retryLater?: boolean }> {
  switch (action.type) {
    case 'check': {
      const { checkedItemIds, error } = await setChecklistItemsChecked(action.tripId, action.checklistId, action.itemIds, action.checked);
      // No row back means the link isn't saved yet (or was removed elsewhere).
      return { error, retryLater: !error && !checkedItemIds };
    }
    case 'assign': {
      const { assignments, error } = await setChecklistItemsAssignees(action.tripId, action.checklistId, action.itemIds, action.personIds);
      return { error, retryLater: !error && !assignments };
    }
    case 'role':
      return await setTripChecklistRole(action.tripId, action.role, action.personId);
    case 'link': {
      const { error } = await linkChecklist(action.tripId, action.checklist.id);
      // Already linked (from another device) counts as done.
      if (error && (error as { code?: string }).code === '23505') return { error: null };
      return { error };
    }
    case 'unlink':
      return await unlinkChecklist(action.tripId, action.checklistId);
    case 'delete-checklist':
      return await deleteChecklist(action.checklistId);
  }
}

/** Sends queued actions in order. Stops at the first one that can't reach the server. */
export async function flushChecklistActions() {
  await ready;
  if (flushing || outbox.length === 0 || !isOnline()) return;
  flushing = true;
  if (!await hasLiveSession()) {
    flushing = false;
    return;
  }
  const userId = currentUserId;
  try {
    while (outbox.length > 0 && currentUserId === userId) {
      const [first] = outbox;
      const { error, retryLater } = await send(first.action);
      if (currentUserId !== userId) return;
      if (error && isNetworkError(error)) break;
      if (error || retryLater) {
        console.warn('Checklist change not accepted yet:', first.action, error);
        if (first.attempts + 1 < MAX_ATTEMPTS) {
          // Try the rest, then this one again next round.
          outbox = [...outbox.slice(1), { ...first, attempts: first.attempts + 1 }];
          persistOutbox();
          if (outbox.every(entry => entry.attempts > 0)) break;
          continue;
        }
        console.error('Dropping checklist change the server keeps refusing:', first.action, error);
      }
      outbox = outbox.slice(1);
      persistOutbox();
    }
  } finally {
    flushing = false;
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => { void flushChecklistActions(); });
  setInterval(() => { if (outbox.length > 0) void flushChecklistActions(); }, 30000);
}
