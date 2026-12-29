import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import './Checklists.css';
import { CHECKLISTS_MIGRATION, loadChecklistLinks } from './checklists';
import { getCachedChecklistLinks } from './checklistOffline';
import { confirmDialog, promptDialog } from './dialogs';
import { generateId } from './tripUtils';
import type { Checklist, ChecklistItem, Trip } from './types';
import type { ChecklistsStatus } from './useChecklists';

interface ChecklistsViewProps {
  checklists: Checklist[];
  status: ChecklistsStatus;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  createChecklist: (name: string) => Promise<Checklist | null>;
  updateChecklist: (id: string, change: (checklist: Checklist) => Checklist) => void;
  removeChecklist: (id: string) => Promise<boolean>;
  trips: Trip[];
  onOpenTrip: (tripId: string) => void;
  /** The trip the user came from, shown as a way back. */
  returnTrip: Trip | null;
}

export function ChecklistsView({
  checklists,
  status,
  selectedId,
  onSelect,
  createChecklist,
  updateChecklist,
  removeChecklist,
  trips,
  onOpenTrip,
  returnTrip,
}: ChecklistsViewProps) {
  const [links, setLinks] = useState<Map<string, string[]>>(new Map());
  const checklistIdsKey = checklists.map(checklist => checklist.id).join(',');

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      // Offline, use the links stored on this device.
      const result = await loadChecklistLinks(checklistIdsKey ? checklistIdsKey.split(',') : [])
        ?? await getCachedChecklistLinks();
      if (!cancelled) setLinks(result);
    })();
    return () => { cancelled = true; };
  }, [checklistIdsKey]);

  const selected = checklists.find(checklist => checklist.id === selectedId) ?? null;
  const tripsById = new Map(trips.map(trip => [trip.id, trip]));
  const linkedTrips = (id: string) => (links.get(id) ?? [])
    .map(tripId => tripsById.get(tripId))
    .filter((trip): trip is Trip => Boolean(trip));

  const handleNew = async () => {
    const name = (await promptDialog({ title: 'New checklist', label: 'Name', placeholder: 'e.g. Before leaving home', confirmLabel: 'Create' }))?.trim();
    if (!name) return;
    const created = await createChecklist(name);
    if (created) onSelect(created.id);
  };

  const returnLink = returnTrip && (
    <button type="button" className="checklists-back" onClick={() => onOpenTrip(returnTrip.id)}>
      ← Back to {returnTrip.name}
    </button>
  );

  if (status === 'missing-tables' || status === 'error') {
    return (
      <main className="dashboard-container checklists-page">
        <header className="checklists-header"><h1>Checklists</h1></header>
        <div className="trip-filter-empty">
          <h2>{status === 'missing-tables' ? 'Checklists need a database update' : 'Checklists could not be loaded'}</h2>
          <p>
            {status === 'missing-tables'
              ? <>Run <code>{CHECKLISTS_MIGRATION}</code> in the Supabase SQL editor, then reload this page.</>
              : 'Check your connection and reload the page.'}
          </p>
        </div>
      </main>
    );
  }

  if (selected) {
    return (
      <main className="dashboard-container checklists-page">
        <div className="checklists-nav-row">
          <button type="button" className="checklists-back" onClick={() => onSelect(null)}>← All checklists</button>
          {returnLink}
        </div>
        <ChecklistEditor
          key={selected.id}
          checklist={selected}
          linkedTrips={linkedTrips(selected.id)}
          onChange={change => updateChecklist(selected.id, change)}
          onOpenTrip={onOpenTrip}
          onDelete={async () => {
            const usedOn = linkedTrips(selected.id).length;
            if (!await confirmDialog({
              title: `Delete “${selected.name}”?`,
              message: usedOn > 0
                ? `It will also be removed from the ${usedOn === 1 ? 'trip' : `${usedOn} trips`} it is linked to.`
                : undefined,
              confirmLabel: 'Delete',
              danger: true,
            })) return;
            if (await removeChecklist(selected.id)) onSelect(null);
          }}
        />
      </main>
    );
  }

  return (
    <main className="dashboard-container checklists-page">
      {returnLink && <div className="checklists-nav-row">{returnLink}</div>}
      <header className="checklists-header">
        <div>
          <h1>Checklists</h1>
          <p>Reusable lists like “Before leaving home” or “Trailhead”. Link them to a trip from its Checklists tab; each trip keeps its own check marks.</p>
        </div>
        <button type="button" className="new-trip-btn" onClick={handleNew} disabled={status === 'loading'}>+ New checklist</button>
      </header>

      {status === 'loading' ? (
        <p className="checklists-muted">Loading…</p>
      ) : checklists.length === 0 ? (
        <div className="trip-filter-empty">
          <h2>No checklists yet</h2>
          <p>Make one for the steps you repeat every trip, then link it to your trips.</p>
          <button type="button" className="new-trip-btn" onClick={handleNew}>+ New checklist</button>
        </div>
      ) : (
        <ul className="checklist-cards">
          {[...checklists].sort((a, b) => a.name.localeCompare(b.name)).map(checklist => {
            const used = linkedTrips(checklist.id);
            return (
              <li key={checklist.id}>
                <button type="button" className="checklist-card" onClick={() => onSelect(checklist.id)}>
                  <span className="checklist-card-name">{checklist.name || 'Untitled checklist'}</span>
                  <span className="checklist-card-meta">
                    {checklist.items.some(item => item.checked)
                      ? <>{checklist.items.filter(item => item.checked).length} of {checklist.items.length} done</>
                      : <>{checklist.items.length} {checklist.items.length === 1 ? 'item' : 'items'}</>}
                    {used.length > 0 && <> · on {used.length} {used.length === 1 ? 'trip' : 'trips'}</>}
                  </span>
                  {checklist.items.length > 0 && (
                    <span className="checklist-card-preview">
                      {checklist.items.slice(0, 3).map(item => item.text).filter(Boolean).join(' · ')}
                      {checklist.items.length > 3 && ' …'}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </main>
  );
}

function ChecklistEditor({
  checklist,
  linkedTrips,
  onChange,
  onOpenTrip,
  onDelete,
}: {
  checklist: Checklist;
  linkedTrips: Trip[];
  onChange: (change: (checklist: Checklist) => Checklist) => void;
  onOpenTrip: (tripId: string) => void;
  onDelete: () => void;
}) {
  const [newItemText, setNewItemText] = useState('');
  const [focusItemId, setFocusItemId] = useState<string | null>(null);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const itemRefs = useRef(new Map<string, HTMLTextAreaElement>());
  const newItemRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLOListElement>(null);

  // Long items wrap onto more lines instead of being cut off.
  const autoSize = (element: HTMLTextAreaElement) => {
    element.style.height = 'auto';
    element.style.height = `${element.scrollHeight}px`;
  };
  // Re-fit when the width changes (rotating a phone, resizing a window).
  useEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver === 'undefined') return;
    let width = list.clientWidth;
    const observer = new ResizeObserver(() => {
      if (list.clientWidth === width) return;
      width = list.clientWidth;
      itemRefs.current.forEach(autoSize);
    });
    observer.observe(list);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!focusItemId) return;
    const input = itemRefs.current.get(focusItemId);
    if (input) {
      input.focus();
      setFocusItemId(null);
    }
  }, [focusItemId, checklist.items]);

  const doneCount = checklist.items.filter(item => item.checked).length;

  const setItems = (change: (items: ChecklistItem[]) => ChecklistItem[]) =>
    onChange(current => ({ ...current, items: change(current.items) }));

  const addItem = () => {
    const text = newItemText.trim();
    if (!text) return;
    setItems(items => [...items, { id: generateId(), text }]);
    setNewItemText('');
  };

  const moveItem = (id: string, offset: number) => setItems(items => {
    const index = items.findIndex(item => item.id === id);
    const target = index + offset;
    if (index < 0 || target < 0 || target >= items.length) return items;
    const next = [...items];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    return next;
  });

  // While dragging, move the item to the row under the finger or pointer.
  const dragToPointer = (id: string, clientY: number) => {
    const rows = [...(listRef.current?.querySelectorAll<HTMLLIElement>('.checklist-edit-item') ?? [])];
    const from = rows.findIndex(row => row.dataset.itemId === id);
    if (from < 0) return;
    let to = rows.findIndex(row => {
      const box = row.getBoundingClientRect();
      return clientY < box.top + box.height / 2;
    });
    if (to < 0) to = rows.length;
    if (to > from) to -= 1;
    if (to !== from) moveItem(id, to - from);
  };

  const handleItemKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>, item: ChecklistItem, index: number) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      const id = generateId();
      setItems(items => {
        const next = [...items];
        next.splice(index + 1, 0, { id, text: '' });
        return next;
      });
      setFocusItemId(id);
    } else if (event.key === 'Backspace' && item.text === '') {
      event.preventDefault();
      const previous = checklist.items[index - 1];
      setItems(items => items.filter(entry => entry.id !== item.id));
      if (previous) setFocusItemId(previous.id);
      else newItemRef.current?.focus();
    } else if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      moveItem(item.id, event.key === 'ArrowUp' ? -1 : 1);
      setFocusItemId(item.id);
    }
  };

  return (
    <article className="checklist-editor">
      <input
        className="checklist-editor-name"
        aria-label="Checklist name"
        value={checklist.name}
        placeholder="Checklist name"
        onChange={event => onChange(current => ({ ...current, name: event.target.value }))}
      />
      <textarea
        ref={element => { if (element) autoSize(element); }}
        className="checklist-editor-description"
        aria-label="Description"
        rows={1}
        value={checklist.description ?? ''}
        placeholder="Add a description (optional)"
        onChange={event => {
          autoSize(event.target);
          onChange(current => ({ ...current, description: event.target.value }));
        }}
      />

      {checklist.items.length > 0 && (
        <div className="checklist-editor-progress">
          <span className="checklist-editor-progress-text">
            {doneCount} of {checklist.items.length} done
          </span>
          <span className="checklist-editor-progress-bar" aria-hidden="true">
            <span style={{ width: `${(doneCount / checklist.items.length) * 100}%` }} />
          </span>
          {doneCount > 0 && (
            <button
              type="button"
              className="link-btn checklist-uncheck-all"
              onClick={() => setItems(items => items.map(item => ({ id: item.id, text: item.text })))}
            >Uncheck all</button>
          )}
        </div>
      )}

      <ol
        className={`checklist-edit-items ${draggedId ? 'is-dragging' : ''}`}
        ref={listRef}
        onPointerMove={event => { if (draggedId) dragToPointer(draggedId, event.clientY); }}
        onPointerUp={() => setDraggedId(null)}
        onPointerCancel={() => setDraggedId(null)}
        onLostPointerCapture={() => setDraggedId(null)}
      >
        {checklist.items.map((item, index) => (
          <li
            key={item.id}
            data-item-id={item.id}
            className={`checklist-edit-item ${draggedId === item.id ? 'dragging' : ''} ${item.checked ? 'checked' : ''}`}
          >
            <button
              type="button"
              className="checklist-drag-handle"
              aria-label={`Reorder “${item.text || 'item'}”. Drag, or use the up and down arrow keys.`}
              title="Drag to reorder"
              onPointerDown={event => {
                event.preventDefault();
                // Captured on the list, which stays put while rows move.
                listRef.current?.setPointerCapture(event.pointerId);
                setDraggedId(item.id);
              }}
              onKeyDown={event => {
                if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                event.preventDefault();
                moveItem(item.id, event.key === 'ArrowUp' ? -1 : 1);
              }}
            >
              <svg viewBox="0 0 10 16" width="10" height="16" aria-hidden="true">
                {[3, 8, 13].map(y => (
                  <g key={y}><circle cx="2.5" cy={y} r="1.4" /><circle cx="7.5" cy={y} r="1.4" /></g>
                ))}
              </svg>
            </button>
            <input
              type="checkbox"
              className="checklist-edit-check"
              checked={Boolean(item.checked)}
              aria-label={`Done: ${item.text || 'item'}`}
              onChange={event => {
                const checked = event.target.checked;
                setItems(items => items.map(entry => {
                  if (entry.id !== item.id) return entry;
                  return checked ? { id: entry.id, text: entry.text, checked: true } : { id: entry.id, text: entry.text };
                }));
              }}
            />
            <textarea
              ref={element => {
                if (element) {
                  itemRefs.current.set(item.id, element);
                  autoSize(element);
                } else {
                  itemRefs.current.delete(item.id);
                }
              }}
              rows={1}
              value={item.text}
              aria-label={`Item ${index + 1}`}
              placeholder="Item"
              enterKeyHint="next"
              onChange={event => {
                autoSize(event.target);
                const text = event.target.value.replace(/\n/g, ' ');
                setItems(items => items.map(entry => entry.id === item.id ? { ...entry, text } : entry));
              }}
              onKeyDown={event => handleItemKeyDown(event, item, index)}
            />
            <button
              type="button"
              className="checklist-icon-btn checklist-remove-btn"
              aria-label={`Remove “${item.text || 'item'}”`}
              title="Remove"
              onClick={() => setItems(items => items.filter(entry => entry.id !== item.id))}
            >
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
              </svg>
            </button>
          </li>
        ))}
      </ol>

      <form
        className="checklist-add-row"
        onSubmit={event => {
          event.preventDefault();
          addItem();
        }}
      >
        <input
          ref={newItemRef}
          value={newItemText}
          placeholder="Add an item"
          aria-label="New item"
          enterKeyHint="done"
          onChange={event => setNewItemText(event.target.value)}
        />
        <button type="submit" className="new-trip-btn" disabled={!newItemText.trim()}>Add</button>
      </form>

      <section className="checklist-editor-footer">
        <div>
          <h2>Linked trips</h2>
          {linkedTrips.length === 0 ? (
            <p className="checklists-muted">Not on any trip yet. Open a trip, go to its Checklists tab and choose “Link a checklist”.</p>
          ) : (
            <ul className="checklist-trip-links">
              {linkedTrips.map(trip => (
                <li key={trip.id}>
                  <button type="button" onClick={() => onOpenTrip(trip.id)}>
                    {trip.name}{trip.isTemplate ? ' (template)' : ''}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <p className="checklists-muted">Item changes show on every linked trip. Ticks here are for this list on its own; each trip keeps its own ticks in its Checklists tab.</p>
        </div>
        <button type="button" className="checklist-delete-btn" onClick={onDelete}>Delete checklist</button>
      </section>
    </article>
  );
}
