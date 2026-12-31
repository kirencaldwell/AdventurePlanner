import { useCallback, useEffect, useRef, useState } from 'react';
import { deleteChecklist, isMissingChecklistTables, loadMyChecklists, saveChecklist, toChecklist } from './checklists';
import { initChecklistOffline, queueChecklistAction } from './checklistOffline';
import { reportOfflineChanges } from './offlineMode';
import { isNetworkError, offlineGet, offlineKeys, offlineSet } from './offlineStore';
import { mergeRecords } from './syncMerge';
import { askWhichVersion } from './tripSync';
import { describeTripConflicts } from './syncMerge';
import { hasLiveSession, supabase } from './supabaseClient';
import { generateId } from './tripUtils';
import type { Checklist } from './types';

export type ChecklistsStatus = 'loading' | 'ready' | 'missing-tables' | 'error';

/** Saves the checklists on this device for offline mode ("Set for offline"). */
export async function saveChecklistsForOffline(userId: string, checklists: Checklist[]) {
  await Promise.all([
    offlineSet(offlineKeys.checklists(userId), checklists),
    offlineSet(offlineKeys.baseChecklists(userId), Object.fromEntries(checklists.map(checklist => [checklist.id, checklist]))),
    offlineSet(offlineKeys.pendingChecklists(userId), []),
  ]);
}

/**
 * Sends the checklists edited in offline mode ("Set to online"), merged with
 * any edits made online meanwhile. Deleted checklists go with the other
 * checklist actions (checklistOffline.ts).
 */
export async function pushOfflineChecklists(userId: string): Promise<{ networkError: boolean; notSaved: string[] }> {
  const [stored, base, pending] = await Promise.all([
    offlineGet<Checklist[]>(offlineKeys.checklists(userId)),
    offlineGet<Record<string, Checklist>>(offlineKeys.baseChecklists(userId)),
    offlineGet<string[]>(offlineKeys.pendingChecklists(userId)),
  ]);
  const notSaved: string[] = [];
  for (const id of pending ?? []) {
    const mine = (stored ?? []).find(checklist => checklist.id === id);
    if (!mine) continue;
    const { data, error: loadError } = await supabase.from('checklists').select('*').eq('id', id).maybeSingle();
    if (loadError) {
      if (isNetworkError(loadError)) return { networkError: true, notSaved };
      notSaved.push(mine.name);
      continue;
    }
    let toSave = mine;
    const theirs = data ? toChecklist(data) : null;
    const before = base?.[id];
    if (theirs && before && theirs.lastModified !== before.lastModified) {
      let result = mergeRecords(before, mine, theirs, 'mine', ['lastModified']);
      if (result.conflicts.length > 0) {
        const prefer = await askWhichVersion(mine.name, describeTripConflicts(result.conflicts), true);
        if (prefer === 'theirs') result = mergeRecords(before, mine, theirs, 'theirs', ['lastModified']);
      }
      toSave = { ...result.merged, id, lastModified: Math.max(Date.now(), theirs.lastModified + 1) };
    } else if (!theirs && before) {
      // Deleted online meanwhile.
      notSaved.push(mine.name);
      continue;
    }
    const { error } = await saveChecklist(toSave);
    if (error) {
      if (isNetworkError(error)) return { networkError: true, notSaved };
      notSaved.push(mine.name);
    }
  }
  return { networkError: false, notSaved };
}

/**
 * The signed-in user's checklists. Edits update local state right away and
 * are saved after a short pause. Only checklists that changed are written, so
 * edits made elsewhere (another device or the Claude connector) aren't
 * overwritten by this tab's copy.
 *
 * Online, they're read from Supabase (again on each `reloadNonce`). In
 * offline mode they come from the copy on this device, and edits stay there
 * until "Set to online".
 */
export function useChecklists(
  userId: string | undefined,
  onSaveError: (message: string) => void,
  offlineMode: boolean,
  reloadNonce: number,
) {
  const [checklists, setChecklists] = useState<Checklist[]>([]);
  const [status, setStatus] = useState<ChecklistsStatus>('loading');
  const lastSavedRef = useRef<Map<string, Checklist>>(new Map());
  // Offline mode: checklists edited since "Set for offline".
  const pendingRef = useRef<Set<string>>(new Set());
  const checklistsRef = useRef<Checklist[]>([]);
  const onSaveErrorRef = useRef(onSaveError);
  useEffect(() => {
    onSaveErrorRef.current = onSaveError;
    checklistsRef.current = checklists;
  });

  const persistPending = useCallback(() => {
    reportOfflineChanges('checklists', pendingRef.current.size);
    if (userId) void offlineSet(offlineKeys.pendingChecklists(userId), [...pendingRef.current]);
  }, [userId]);

  const reload = useCallback(async () => {
    if (!userId) return;
    await initChecklistOffline(userId);
    if (offlineMode) {
      const [cached, pending] = await Promise.all([
        offlineGet<Checklist[]>(offlineKeys.checklists(userId)),
        offlineGet<string[]>(offlineKeys.pendingChecklists(userId)),
      ]);
      pendingRef.current = new Set(Array.isArray(pending) ? pending : []);
      reportOfflineChanges('checklists', pendingRef.current.size);
      const list = Array.isArray(cached) ? cached : [];
      lastSavedRef.current = new Map(list.map(checklist => [checklist.id, checklist]));
      checklistsRef.current = list;
      setChecklists(list);
      setStatus('ready');
      return;
    }
    pendingRef.current = new Set();
    reportOfflineChanges('checklists', 0);
    if (!await hasLiveSession()) {
      setStatus(previous => (previous === 'loading' ? 'ready' : previous));
      return;
    }
    const { checklists: loaded, error } = await loadMyChecklists(userId);
    if (error) {
      if (isNetworkError(error)) {
        setStatus(previous => (previous === 'loading' ? 'ready' : previous));
        return;
      }
      console.error('Failed to load checklists:', error);
      setStatus(isMissingChecklistTables(error) ? 'missing-tables' : 'error');
      return;
    }
    // Keep local edits that haven't been sent yet; keep unchanged ones as
    // the same object, so nothing re-renders.
    const saved = lastSavedRef.current;
    const local = new Map(checklistsRef.current.map(checklist => [checklist.id, checklist]));
    const unsent = (id: string) => local.has(id) && saved.has(id) && saved.get(id) !== local.get(id);
    const nextSaved = new Map<string, Checklist>();
    const merged = loaded.map(checklist => {
      const mine = local.get(checklist.id);
      if (mine && unsent(checklist.id)) {
        nextSaved.set(checklist.id, saved.get(checklist.id)!);
        return mine;
      }
      const keep = mine && mine.lastModified === checklist.lastModified ? mine : checklist;
      nextSaved.set(checklist.id, keep);
      return keep;
    });
    lastSavedRef.current = nextSaved;
    setChecklists(merged.sort((a, b) => a.name.localeCompare(b.name)));
    setStatus('ready');
  }, [userId, offlineMode]);

  useEffect(() => {
    if (!userId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clears checklists when the user signs out
      setChecklists([]);
      setStatus('loading');
      lastSavedRef.current = new Map();
      pendingRef.current = new Set();
      reportOfflineChanges('checklists', 0);
      return;
    }
    void reload();
  }, [userId, reload, reloadNonce]);

  // Save changed checklists (debounced)
  useEffect(() => {
    if (!userId || status !== 'ready') return;
    const timeoutId = setTimeout(() => {
      const saved = lastSavedRef.current;
      const changed = checklists.filter(checklist => saved.has(checklist.id) && saved.get(checklist.id) !== checklist);
      if (changed.length === 0) return;
      changed.forEach(checklist => saved.set(checklist.id, checklist));
      if (offlineMode) {
        changed.forEach(checklist => pendingRef.current.add(checklist.id));
        persistPending();
        void offlineSet(offlineKeys.checklists(userId), checklists);
        return;
      }
      changed.forEach(checklist => {
        void saveChecklist(checklist).then(({ error }) => {
          if (!error) return;
          // Tried again on the next change or refresh.
          if (saved.get(checklist.id) === checklist) saved.set(checklist.id, { ...checklist });
          if (isNetworkError(error)) return;
          console.error('Failed to save checklist:', error);
          onSaveErrorRef.current(`Couldn't save “${checklist.name}”: ${error.message}`);
        });
      });
    }, 800);
    return () => clearTimeout(timeoutId);
  }, [checklists, userId, status, offlineMode, reloadNonce, persistPending]);

  /** Creates a checklist and saves it right away, so it can be linked to a trip. In offline mode it's sent by "Set to online". */
  const createChecklist = useCallback(async (name: string): Promise<Checklist | null> => {
    if (!userId) return null;
    const checklist: Checklist = {
      id: generateId(),
      userId,
      name: name.trim() || 'New checklist',
      description: '',
      items: [],
      lastModified: Date.now(),
    };
    if (offlineMode) {
      pendingRef.current.add(checklist.id);
      persistPending();
      lastSavedRef.current.set(checklist.id, checklist);
      const next = [...checklistsRef.current, checklist];
      checklistsRef.current = next;
      void offlineSet(offlineKeys.checklists(userId), next);
      setChecklists(next);
      return checklist;
    }
    const { error } = await saveChecklist(checklist);
    if (error) {
      console.error('Failed to create checklist:', error);
      onSaveErrorRef.current(isNetworkError(error)
        ? "Couldn't create the checklist: can't reach the server."
        : `Couldn't create the checklist: ${error.message}`);
      return null;
    }
    lastSavedRef.current.set(checklist.id, checklist);
    setChecklists(previous => [...previous, checklist]);
    return checklist;
  }, [userId, offlineMode, persistPending]);

  const updateChecklist = useCallback((id: string, change: (checklist: Checklist) => Checklist) => {
    setChecklists(previous => previous.map(checklist =>
      checklist.id === id ? { ...change(checklist), lastModified: Date.now() } : checklist,
    ));
  }, []);

  const removeChecklist = useCallback(async (id: string) => {
    if (offlineMode) {
      queueChecklistAction({ type: 'delete-checklist', checklistId: id });
      if (pendingRef.current.delete(id)) persistPending();
    } else {
      const { error } = await deleteChecklist(id);
      if (error) {
        console.error('Failed to delete checklist:', error);
        onSaveErrorRef.current(isNetworkError(error)
          ? "Couldn't delete the checklist: can't reach the server."
          : `Couldn't delete the checklist: ${error.message}`);
        return false;
      }
    }
    lastSavedRef.current.delete(id);
    setChecklists(previous => {
      const next = previous.filter(checklist => checklist.id !== id);
      if (offlineMode && userId) void offlineSet(offlineKeys.checklists(userId), next);
      return next;
    });
    return true;
  }, [offlineMode, userId, persistPending]);

  return { checklists, status, reload, createChecklist, updateChecklist, removeChecklist };
}
