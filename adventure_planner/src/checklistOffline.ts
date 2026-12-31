// Offline mode for trip checklists: a copy of each trip's linked checklists,
// check marks and assignments (saved by "Set for offline"), and a queue of
// the actions (ticks, assignments, roles, links, unlinks, deletes) made in
// offline mode, sent in order by "Set to online".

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
import { isNetworkError, offlineGet, offlineKeys, offlineSet } from './offlineStore';
import { reportOfflineChanges } from './offlineMode';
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
  /** Times the server refused it while sending. */
  attempts: number;
}

// A link can be refused until the checklist or trip it needs is saved, so a
// refused action is tried again after the others, up to this many rounds.
const MAX_ATTEMPTS = 5;

let currentUserId: string | null = null;
let outbox: QueuedAction[] = [];
let tripLinks: Record<string, TripChecklist[]> = {};
let ready: Promise<void> = Promise.resolve();
let flushing = false;
const linkListeners = new Set<(tripId: string) => void>();

const persistOutbox = () => {
  reportOfflineChanges('checklist-actions', outbox.length);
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
  reportOfflineChanges('checklist-actions', 0);
  if (!userId) return (ready = Promise.resolve());
  ready = (async () => {
    const [storedOutbox, storedLinks] = await Promise.all([
      offlineGet<QueuedAction[]>(offlineKeys.checklistOutbox(userId)),
      offlineGet<Record<string, TripChecklist[]>>(offlineKeys.tripChecklists(userId)),
    ]);
    if (currentUserId !== userId) return;
    outbox = Array.isArray(storedOutbox) ? storedOutbox : [];
    tripLinks = storedLinks && typeof storedLinks === 'object' ? storedLinks : {};
    reportOfflineChanges('checklist-actions', outbox.length);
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

/** Fetches and stores the checklists of every trip, so each opens offline. True if it worked. */
export async function prefetchTripChecklists(tripIds: string[]) {
  if (!currentUserId) return false;
  await ready;
  if (tripIds.length === 0) return true;
  if (!await hasLiveSession()) return false;
  const { byTrip, error } = await loadTripChecklistsForTrips(tripIds);
  if (error) return false;
  outbox = [];
  persistOutbox();
  tripLinks = Object.fromEntries(tripIds.map(tripId => [tripId, byTrip.get(tripId) ?? []]));
  await offlineSet(offlineKeys.tripChecklists(currentUserId), tripLinks);
  tripIds.forEach(tripId => linkListeners.forEach(listener => listener(tripId)));
  return true;
}

/** Called when another part of the app refreshed a trip's stored checklists. */
export function onTripChecklistsCached(listener: (tripId: string) => void) {
  linkListeners.add(listener);
  return () => { linkListeners.delete(listener); };
}

/** Records an action made in offline mode. */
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

/**
 * Sends queued actions in order ("Set to online"). An action the server
 * refuses (say, a tick on a link that isn't saved yet) is tried again after
 * the others, until a round makes no progress. Returns false if the
 * connection dropped, with the rest still queued.
 */
export async function flushChecklistActions() {
  await ready;
  if (flushing) return false;
  if (outbox.length === 0) return true;
  flushing = true;
  const userId = currentUserId;
  try {
    let round = outbox.map(entry => ({ ...entry, attempts: 0 }));
    for (let pass = 0; pass < MAX_ATTEMPTS && round.length > 0; pass += 1) {
      const refused: QueuedAction[] = [];
      for (const entry of round) {
        const { error, retryLater } = await send(entry.action);
        if (currentUserId !== userId) return false;
        if (error && isNetworkError(error)) {
          outbox = [...refused, ...round.slice(round.indexOf(entry))];
          persistOutbox();
          return false;
        }
        if (error || retryLater) {
          console.warn('Checklist change not accepted yet:', entry.action, error);
          refused.push({ ...entry, attempts: entry.attempts + 1 });
        }
      }
      if (refused.length === round.length) {
        console.error('Dropping checklist changes the server refused:', refused);
        break;
      }
      round = refused;
    }
    outbox = [];
    persistOutbox();
    return true;
  } finally {
    flushing = false;
  }
}
