import { useCallback, useEffect, useRef, useState } from 'react';
import { isMissingChecklistTables, loadMyChecklists, saveChecklist } from './checklists';
import { flushChecklistActions, initChecklistOffline, queueChecklistAction } from './checklistOffline';
import { isNetworkError, isOnline, offlineGet, offlineKeys, offlineSet } from './offlineStore';
import { reportPending, useOnline, useRetryTick } from './syncStatus';
import { hasLiveSession } from './supabaseClient';
import { generateId } from './tripUtils';
import type { Checklist } from './types';

export type ChecklistsStatus = 'loading' | 'ready' | 'missing-tables' | 'error';

/**
 * The signed-in user's checklists. Edits update local state right away and
 * are saved after a short pause. Only checklists that changed are written, so
 * edits made elsewhere (another device or the Claude connector) aren't
 * overwritten by this tab's copy.
 *
 * A copy is kept on this device, so checklists open and can be edited
 * offline; edits made offline are sent once the device is back online.
 */
export function useChecklists(userId: string | undefined, onSaveError: (message: string) => void) {
  const [checklists, setChecklists] = useState<Checklist[]>([]);
  const [status, setStatus] = useState<ChecklistsStatus>('loading');
  const lastSavedRef = useRef<Map<string, Checklist>>(new Map());
  // Checklists with edits (or that were created) not yet on the server.
  const pendingRef = useRef<Set<string>>(new Set());
  const checklistsRef = useRef<Checklist[]>([]);
  const onSaveErrorRef = useRef(onSaveError);
  useEffect(() => {
    onSaveErrorRef.current = onSaveError;
    checklistsRef.current = checklists;
  });
  const online = useOnline();
  const [pendingCount, setPendingCount] = useState(0);
  const retryTick = useRetryTick(pendingCount > 0 && online);

  const persistPending = useCallback(() => {
    setPendingCount(pendingRef.current.size);
    reportPending('checklists', pendingRef.current.size);
    if (userId) void offlineSet(offlineKeys.pendingChecklists(userId), [...pendingRef.current]);
  }, [userId]);

  const reload = useCallback(async () => {
    if (!userId) return;
    await initChecklistOffline(userId);
    // Without a session (offline, or just reconnected), keep the copy on this device.
    if (!isOnline() || !await hasLiveSession()) {
      setStatus(previous => (previous === 'loading' ? 'ready' : previous));
      return;
    }
    const { checklists: loaded, error } = await loadMyChecklists(userId);
    if (error) {
      if (isNetworkError(error)) return; // Keep showing the copy on this device.
      console.error('Failed to load checklists:', error);
      setStatus(isMissingChecklistTables(error) ? 'missing-tables' : 'error');
      return;
    }
    // Keep local edits that haven't reached the server yet.
    const local = new Map(checklistsRef.current.map(checklist => [checklist.id, checklist]));
    const pending = pendingRef.current;
    const merged = loaded.map(checklist => (pending.has(checklist.id) && local.get(checklist.id)) || checklist);
    const loadedIds = new Set(loaded.map(checklist => checklist.id));
    for (const id of pending) {
      const checklist = local.get(id);
      if (checklist && !loadedIds.has(id)) merged.push(checklist);
    }
    lastSavedRef.current = new Map(loaded.filter(checklist => !pending.has(checklist.id)).map(checklist => [checklist.id, checklist]));
    // Checklists still pending are saved by the effect below.
    merged.forEach(checklist => { if (pending.has(checklist.id)) lastSavedRef.current.set(checklist.id, { ...checklist }); });
    setChecklists(merged.sort((a, b) => a.name.localeCompare(b.name)));
    setStatus('ready');
  }, [userId]);

  useEffect(() => {
    if (!userId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clears checklists when the user signs out
      setChecklists([]);
      setStatus('loading');
      lastSavedRef.current = new Map();
      pendingRef.current = new Set();
      setPendingCount(0);
      reportPending('checklists', 0);
      return;
    }
    let cancelled = false;
    void (async () => {
      // Show the copy on this device first, then refresh from the server.
      const [cached, pending] = await Promise.all([
        offlineGet<Checklist[]>(offlineKeys.checklists(userId)),
        offlineGet<string[]>(offlineKeys.pendingChecklists(userId)),
      ]);
      if (cancelled) return;
      pendingRef.current = new Set(Array.isArray(pending) ? pending : []);
      setPendingCount(pendingRef.current.size);
      reportPending('checklists', pendingRef.current.size);
      if (Array.isArray(cached)) {
        // Checklists still pending are stored as a copy, so the save effect sends them.
        lastSavedRef.current = new Map(cached.map(checklist => [
          checklist.id,
          pendingRef.current.has(checklist.id) ? { ...checklist } : checklist,
        ]));
        checklistsRef.current = cached;
        setChecklists(cached);
        setStatus('ready');
      }
      await reload();
    })();
    return () => { cancelled = true; };
  }, [userId, reload]);

  // Keep this device's copy current.
  useEffect(() => {
    if (!userId || status !== 'ready') return;
    const timeoutId = setTimeout(() => void offlineSet(offlineKeys.checklists(userId), checklists), 300);
    return () => clearTimeout(timeoutId);
  }, [checklists, userId, status]);

  // Save changed checklists (debounced)
  useEffect(() => {
    if (!userId || status !== 'ready') return;
    const timeoutId = setTimeout(() => {
      const saved = lastSavedRef.current;
      const changed = checklists.filter(checklist => saved.has(checklist.id) && saved.get(checklist.id) !== checklist);
      if (changed.length === 0) return;
      changed.forEach(checklist => pendingRef.current.add(checklist.id));
      persistPending();
      if (!isOnline()) return; // Sent when the connection comes back.
      void hasLiveSession().then(live => live && changed.forEach(checklist => {
        saved.set(checklist.id, checklist);
        void saveChecklist(checklist).then(({ error }) => {
          if (error) {
            if (saved.get(checklist.id) === checklist) saved.set(checklist.id, { ...checklist });
            if (isNetworkError(error)) return; // Kept and retried later.
            console.error('Failed to save checklist:', error);
            onSaveErrorRef.current(`Couldn't save “${checklist.name}”: ${error.message}`);
            return;
          }
          if (checklistsRef.current.find(entry => entry.id === checklist.id) === checklist) {
            pendingRef.current.delete(checklist.id);
            persistPending();
          }
        });
      }));
    }, 800);
    return () => clearTimeout(timeoutId);
  }, [checklists, userId, status, online, retryTick, persistPending]);

  /** Creates a checklist and saves it right away, so it can be linked to a trip. Offline, it's saved later. */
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
    const { error } = isOnline() ? await saveChecklist(checklist) : { error: new Error('offline') };
    if (error) {
      if (!isNetworkError(error)) {
        console.error('Failed to create checklist:', error);
        onSaveErrorRef.current(`Couldn't create the checklist: ${error.message}`);
        return null;
      }
      // Keep it on this device; the save effect sends it once online.
      pendingRef.current.add(checklist.id);
      persistPending();
      lastSavedRef.current.set(checklist.id, { ...checklist });
    } else {
      lastSavedRef.current.set(checklist.id, checklist);
    }
    setChecklists(previous => [...previous, checklist]);
    return checklist;
  }, [userId, persistPending]);

  const updateChecklist = useCallback((id: string, change: (checklist: Checklist) => Checklist) => {
    setChecklists(previous => previous.map(checklist =>
      checklist.id === id ? { ...change(checklist), lastModified: Date.now() } : checklist,
    ));
  }, []);

  const removeChecklist = useCallback(async (id: string) => {
    queueChecklistAction({ type: 'delete-checklist', checklistId: id });
    lastSavedRef.current.delete(id);
    if (pendingRef.current.delete(id)) persistPending();
    setChecklists(previous => previous.filter(checklist => checklist.id !== id));
    void flushChecklistActions();
    return true;
  }, [persistPending]);

  return { checklists, status, reload, createChecklist, updateChecklist, removeChecklist };
}
