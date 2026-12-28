import { useEffect, useRef, useState } from 'react';
import './Checklists.css';
import {
  CHECKLISTS_MIGRATION,
  isMissingChecklistTables,
  linkChecklist,
  loadTripChecklists,
  setChecklistItemsChecked,
  unlinkChecklist,
} from './checklists';
import {
  cacheTripChecklists,
  flushChecklistActions,
  getCachedTripChecklists,
  hasQueuedChecklistActions,
  onTripChecklistsCached,
  queueChecklistAction,
  withPendingActions,
  type ChecklistAction,
} from './checklistOffline';
import { isNetworkError, isOnline } from './offlineStore';
import { hasLiveSession } from './supabaseClient';
import { confirmDialog, promptDialog } from './dialogs';
import type { Checklist, Trip, TripChecklist } from './types';

interface TripChecklistsTabProps {
  trip: Trip;
  userId: string;
  /** The signed-in user's own checklists (fresher than the copy loaded with the trip). */
  myChecklists: Checklist[];
  createChecklist: (name: string) => Promise<Checklist | null>;
  onEditChecklist: (checklistId: string) => void;
  showToast: (message: string) => void;
}

export function TripChecklistsTab({ trip, userId, myChecklists, createChecklist, onEditChecklist, showToast }: TripChecklistsTabProps) {
  const [links, setLinks] = useState<TripChecklist[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'missing-tables' | 'error'>('loading');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      // Show the copy on this device first, then refresh from the server.
      const cached = await getCachedTripChecklists(trip.id);
      if (cancelled) return;
      if (cached) {
        setLinks(cached);
        setState('ready');
      }
      if (!isOnline() || !await hasLiveSession()) {
        if (!cancelled && !cached) setState('ready');
        return;
      }
      const { links: loaded, error } = await loadTripChecklists(trip.id);
      if (cancelled) return;
      if (error) {
        if (isNetworkError(error)) {
          setState('ready');
          return;
        }
        console.error('Failed to load trip checklists:', error);
        setState(isMissingChecklistTables(error) ? 'missing-tables' : 'error');
        return;
      }
      setLinks(withPendingActions(trip.id, loaded));
      setState('ready');
    })();
    // Pick up a refresh of this trip's stored checklists (after reconnecting).
    const stop = onTripChecklistsCached(tripId => {
      if (tripId !== trip.id) return;
      void getCachedTripChecklists(trip.id).then(cached => { if (!cancelled && cached) setLinks(cached); });
    });
    return () => { cancelled = true; stop(); };
  }, [trip.id]);

  // Keep this device's copy current.
  useEffect(() => {
    if (state === 'ready') cacheTripChecklists(trip.id, links);
  }, [links, state, trip.id]);

  // Close the ⋯ menu on outside click
  useEffect(() => {
    if (!openMenuId) return;
    const close = (event: PointerEvent) => {
      if (!(event.target as Element).closest?.('.trip-checklist-menu')) setOpenMenuId(null);
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [openMenuId]);

  // Use the latest copy of the user's own checklists, so edits made on the
  // Checklists page show here without a reload.
  const mine = new Map(myChecklists.map(checklist => [checklist.id, checklist]));
  const shown = links.map(link => ({ ...link, checklist: mine.get(link.checklist.id) ?? link.checklist }));
  const linkedIds = new Set(links.map(link => link.checklist.id));

  const setChecked = async (checklistId: string, itemIds: string[], checked: boolean) => {
    const action: ChecklistAction = { type: 'check', tripId: trip.id, checklistId, itemIds, checked };
    const before = links;
    setLinks(previous => previous.map(link => {
      if (link.checklist.id !== checklistId) return link;
      const ids = new Set(link.checkedItemIds);
      itemIds.forEach(id => (checked ? ids.add(id) : ids.delete(id)));
      return { ...link, checkedItemIds: [...ids] };
    }));
    // Offline, or with earlier changes still waiting, queue it so they're sent in order.
    if (!isOnline() || hasQueuedChecklistActions() || !await hasLiveSession()) {
      queueChecklistAction(action);
      void flushChecklistActions();
      return;
    }
    const { checkedItemIds, error } = await setChecklistItemsChecked(trip.id, checklistId, itemIds, checked);
    if (error && isNetworkError(error)) {
      queueChecklistAction(action);
      return;
    }
    if (error || !checkedItemIds) {
      console.error('Failed to update checklist:', error);
      setLinks(before);
      showToast(`Couldn't save the check mark${error ? `: ${error.message}` : '.'}`);
      return;
    }
    // Take the saved list, which includes anyone else's ticks made meanwhile.
    setLinks(previous => previous.map(link => link.checklist.id === checklistId ? { ...link, checkedItemIds } : link));
  };

  /** Sends an action now, or queues it when offline. False if the server refused it. */
  const sendOrQueue = async (action: ChecklistAction, send: () => Promise<{ error: { message: string } | null }>, failure: string) => {
    if (isOnline() && !hasQueuedChecklistActions() && await hasLiveSession()) {
      const { error } = await send();
      if (!error) return true;
      if (!isNetworkError(error)) {
        console.error(failure, error);
        showToast(`${failure}: ${error.message}`);
        return false;
      }
    }
    queueChecklistAction(action);
    void flushChecklistActions();
    return true;
  };

  const link = async (checklist: Checklist) => {
    setPickerOpen(false);
    const ok = await sendOrQueue(
      { type: 'link', tripId: trip.id, checklist },
      () => linkChecklist(trip.id, checklist.id),
      "Couldn't add the checklist",
    );
    if (!ok) return;
    setLinks(previous => previous.some(entry => entry.checklist.id === checklist.id) ? previous : [...previous, { checklist, checkedItemIds: [] }]);
  };

  const unlink = async (checklist: Checklist) => {
    setOpenMenuId(null);
    if (!await confirmDialog({
      title: `Remove “${checklist.name}” from this trip?`,
      message: 'The checklist itself stays on your Checklists page.',
      confirmLabel: 'Remove',
    })) return;
    const ok = await sendOrQueue(
      { type: 'unlink', tripId: trip.id, checklistId: checklist.id },
      () => unlinkChecklist(trip.id, checklist.id),
      "Couldn't remove the checklist",
    );
    if (!ok) return;
    setLinks(previous => previous.filter(entry => entry.checklist.id !== checklist.id));
  };

  const createAndLink = async () => {
    setPickerOpen(false);
    const name = (await promptDialog({ title: 'New checklist', label: 'Name', placeholder: 'e.g. Trailhead', confirmLabel: 'Create' }))?.trim();
    if (!name) return;
    const created = await createChecklist(name);
    if (!created) return;
    const ok = await sendOrQueue(
      { type: 'link', tripId: trip.id, checklist: created },
      () => linkChecklist(trip.id, created.id),
      "Couldn't add the checklist",
    );
    if (!ok) return;
    setLinks(previous => [...previous, { checklist: created, checkedItemIds: [] }]);
    onEditChecklist(created.id);
  };

  if (state === 'missing-tables' || state === 'error') {
    return (
      <div className="trip-checklists">
        <div className="trip-filter-empty">
          <h2>{state === 'missing-tables' ? 'Checklists need a database update' : 'Checklists could not be loaded'}</h2>
          <p>
            {state === 'missing-tables'
              ? <>Run <code>{CHECKLISTS_MIGRATION}</code> in the Supabase SQL editor, then reload.</>
              : 'Check your connection and reload the page.'}
          </p>
        </div>
      </div>
    );
  }

  const available = myChecklists.filter(checklist => !linkedIds.has(checklist.id))
    .sort((a, b) => a.name.localeCompare(b.name));

  return (
    <div className="trip-checklists">
      <header className="trip-checklists-header">
        <h2>Checklists</h2>
        <button type="button" className="new-trip-btn" onClick={() => setPickerOpen(true)} disabled={state === 'loading'}>
          + Link a checklist
        </button>
      </header>

      {state === 'loading' ? (
        <p className="checklists-muted">Loading…</p>
      ) : shown.length === 0 ? (
        <div className="trip-filter-empty">
          <h2>No checklists on this {trip.isTemplate ? 'template' : 'trip'}</h2>
          <p>Link one of your checklists, like “Before leaving home”, and tick items off for this {trip.isTemplate ? 'template' : 'trip'}.</p>
          <button type="button" className="new-trip-btn" onClick={() => setPickerOpen(true)}>+ Link a checklist</button>
        </div>
      ) : (
        <div className="trip-checklist-list">
          {shown.map(({ checklist, checkedItemIds }) => {
            const checked = new Set(checkedItemIds);
            const done = checklist.items.filter(item => checked.has(item.id)).length;
            const total = checklist.items.length;
            const isMine = checklist.userId === userId;
            return (
              <section key={checklist.id} className={`trip-checklist ${total > 0 && done === total ? 'complete' : ''}`}>
                <header className="trip-checklist-header">
                  <div className="trip-checklist-title">
                    <h3>{checklist.name || 'Untitled checklist'}</h3>
                    <span className="trip-checklist-count">{done} of {total}</span>
                  </div>
                  <div className="trip-checklist-menu">
                    <button
                      type="button"
                      className="checklist-icon-btn"
                      aria-label={`More for ${checklist.name}`}
                      aria-expanded={openMenuId === checklist.id}
                      onClick={() => setOpenMenuId(openMenuId === checklist.id ? null : checklist.id)}
                    >⋯</button>
                    {openMenuId === checklist.id && (
                      <div className="trip-checklist-menu-list" role="menu">
                        {isMine && (
                          <button type="button" role="menuitem" onClick={() => onEditChecklist(checklist.id)}>Edit checklist</button>
                        )}
                        {done > 0 && (
                          <button type="button" role="menuitem" onClick={() => {
                            setOpenMenuId(null);
                            void setChecked(checklist.id, checkedItemIds, false);
                          }}>Uncheck all</button>
                        )}
                        <button type="button" role="menuitem" className="danger-text" onClick={() => unlink(checklist)}>Remove from {trip.isTemplate ? 'template' : 'trip'}</button>
                      </div>
                    )}
                  </div>
                </header>
                {checklist.description && <p className="trip-checklist-description">{checklist.description}</p>}
                {total > 0 && (
                  <div className="trip-checklist-progress" aria-hidden="true">
                    <span style={{ width: `${(done / total) * 100}%` }} />
                  </div>
                )}
                {total === 0 ? (
                  <p className="checklists-muted">
                    This checklist is empty.{' '}
                    {isMine && <button type="button" className="link-btn" onClick={() => onEditChecklist(checklist.id)}>Add items</button>}
                  </p>
                ) : (
                  <ul className="trip-checklist-items">
                    {checklist.items.map(item => (
                      <li key={item.id}>
                        <label className={checked.has(item.id) ? 'checked' : ''}>
                          <input
                            type="checkbox"
                            checked={checked.has(item.id)}
                            onChange={event => void setChecked(checklist.id, [item.id], event.target.checked)}
                          />
                          <span>{item.text || 'Untitled item'}</span>
                        </label>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      )}

      {pickerOpen && (
        <ChecklistPicker
          available={available}
          hasAny={myChecklists.length > 0}
          onPick={link}
          onCreate={createAndLink}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  );
}

function ChecklistPicker({
  available,
  hasAny,
  onPick,
  onCreate,
  onClose,
}: {
  available: Checklist[];
  hasAny: boolean;
  onPick: (checklist: Checklist) => void;
  onCreate: () => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    dialogRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  return (
    <div className="app-dialog-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div ref={dialogRef} className="app-dialog checklist-picker" role="dialog" aria-modal="true" aria-labelledby="checklist-picker-title">
        <h2 id="checklist-picker-title">Link a checklist</h2>
        {available.length === 0 ? (
          <p className="app-dialog-message">
            {hasAny ? 'All your checklists are already on this trip.' : "You don't have any checklists yet."}
          </p>
        ) : (
          <ul className="checklist-picker-list">
            {available.map(checklist => (
              <li key={checklist.id}>
                <button type="button" onClick={() => onPick(checklist)}>
                  <span className="checklist-card-name">{checklist.name || 'Untitled checklist'}</span>
                  <span className="checklist-card-meta">{checklist.items.length} {checklist.items.length === 1 ? 'item' : 'items'}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="app-dialog-actions">
          <button type="button" className="app-dialog-cancel" onClick={onClose}>Cancel</button>
          <button type="button" className="app-dialog-confirm" onClick={onCreate}>+ New checklist</button>
        </div>
      </div>
    </div>
  );
}
