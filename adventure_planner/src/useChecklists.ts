import { useCallback, useEffect, useRef, useState } from 'react';
import { deleteChecklist, isMissingChecklistTables, loadMyChecklists, saveChecklist } from './checklists';
import { generateId } from './tripUtils';
import type { Checklist } from './types';

export type ChecklistsStatus = 'loading' | 'ready' | 'missing-tables' | 'error';

/**
 * The signed-in user's checklists. Edits update local state right away and
 * are saved after a short pause. Only checklists that changed are written, so
 * edits made elsewhere (another device or the Claude connector) aren't
 * overwritten by this tab's copy.
 */
export function useChecklists(userId: string | undefined, onSaveError: (message: string) => void) {
  const [checklists, setChecklists] = useState<Checklist[]>([]);
  const [status, setStatus] = useState<ChecklistsStatus>('loading');
  const lastSavedRef = useRef<Map<string, Checklist>>(new Map());
  const onSaveErrorRef = useRef(onSaveError);
  useEffect(() => {
    onSaveErrorRef.current = onSaveError;
  });

  const reload = useCallback(async () => {
    if (!userId) return;
    const { checklists: loaded, error } = await loadMyChecklists(userId);
    if (error) {
      console.error('Failed to load checklists:', error);
      setStatus(isMissingChecklistTables(error) ? 'missing-tables' : 'error');
      return;
    }
    lastSavedRef.current = new Map(loaded.map(checklist => [checklist.id, checklist]));
    setChecklists(loaded);
    setStatus('ready');
  }, [userId]);

  useEffect(() => {
    if (!userId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clears checklists when the user signs out
      setChecklists([]);
      setStatus('loading');
      lastSavedRef.current = new Map();
      return;
    }
    void reload();
  }, [userId, reload]);

  // Save changed checklists (debounced)
  useEffect(() => {
    if (!userId || status !== 'ready') return;
    const timeoutId = setTimeout(() => {
      const saved = lastSavedRef.current;
      const changed = checklists.filter(checklist => saved.has(checklist.id) && saved.get(checklist.id) !== checklist);
      changed.forEach(checklist => {
        saved.set(checklist.id, checklist);
        void saveChecklist(checklist).then(({ error }) => {
          if (!error) return;
          console.error('Failed to save checklist:', error);
          if (saved.get(checklist.id) === checklist) saved.delete(checklist.id);
          onSaveErrorRef.current(`Couldn't save “${checklist.name}”: ${error.message}`);
        });
      });
    }, 800);
    return () => clearTimeout(timeoutId);
  }, [checklists, userId, status]);

  /** Creates a checklist and saves it right away, so it can be linked to a trip. */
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
    const { error } = await saveChecklist(checklist);
    if (error) {
      console.error('Failed to create checklist:', error);
      onSaveErrorRef.current(`Couldn't create the checklist: ${error.message}`);
      return null;
    }
    lastSavedRef.current.set(checklist.id, checklist);
    setChecklists(previous => [...previous, checklist]);
    return checklist;
  }, [userId]);

  const updateChecklist = useCallback((id: string, change: (checklist: Checklist) => Checklist) => {
    setChecklists(previous => previous.map(checklist =>
      checklist.id === id ? { ...change(checklist), lastModified: Date.now() } : checklist,
    ));
  }, []);

  const removeChecklist = useCallback(async (id: string) => {
    const { error } = await deleteChecklist(id);
    if (error) {
      console.error('Failed to delete checklist:', error);
      onSaveErrorRef.current(`Couldn't delete the checklist: ${error.message}`);
      return false;
    }
    lastSavedRef.current.delete(id);
    setChecklists(previous => previous.filter(checklist => checklist.id !== id));
    return true;
  }, []);

  return { checklists, status, reload, createChecklist, updateChecklist, removeChecklist };
}
