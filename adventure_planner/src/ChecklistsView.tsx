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
                    {checklist.items.length} {checklist.items.length === 1 ? 'item' : 'items'}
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
  const itemRefs = useRef(new Map<string, HTMLInputElement>());
  const newItemRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!focusItemId) return;
    const input = itemRefs.current.get(focusItemId);
    if (input) {
      input.focus();
      setFocusItemId(null);
    }
  }, [focusItemId, checklist.items]);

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

  const handleItemKeyDown = (event: KeyboardEvent<HTMLInputElement>, item: ChecklistItem, index: number) => {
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
        className="checklist-editor-description"
        aria-label="Description"
        rows={2}
        value={checklist.description ?? ''}
        placeholder="Add a description (optional)"
        onChange={event => onChange(current => ({ ...current, description: event.target.value }))}
      />

      <ol className="checklist-edit-items">
        {checklist.items.map((item, index) => (
          <li
            key={item.id}
            className={`checklist-edit-item ${draggedId === item.id ? 'dragging' : ''}`}
            onDragOver={event => {
              if (!draggedId || draggedId === item.id) return;
              event.preventDefault();
              const from = checklist.items.findIndex(entry => entry.id === draggedId);
              moveItem(draggedId, index - from);
            }}
          >
            <span
              className="checklist-drag-handle"
              draggable
              onDragStart={event => {
                event.dataTransfer.effectAllowed = 'move';
                setDraggedId(item.id);
              }}
              onDragEnd={() => setDraggedId(null)}
              title="Drag to reorder"
              aria-hidden="true"
            >⋮⋮</span>
            <span className="checklist-box" aria-hidden="true" />
            <input
              ref={element => {
                if (element) itemRefs.current.set(item.id, element);
                else itemRefs.current.delete(item.id);
              }}
              value={item.text}
              aria-label={`Item ${index + 1}`}
              placeholder="Item"
              onChange={event => {
                const text = event.target.value;
                setItems(items => items.map(entry => entry.id === item.id ? { ...entry, text } : entry));
              }}
              onKeyDown={event => handleItemKeyDown(event, item, index)}
            />
            <span className="checklist-item-tools">
              <button type="button" className="checklist-icon-btn" aria-label={`Move “${item.text || 'item'}” up`} disabled={index === 0} onClick={() => moveItem(item.id, -1)}>↑</button>
              <button type="button" className="checklist-icon-btn" aria-label={`Move “${item.text || 'item'}” down`} disabled={index === checklist.items.length - 1} onClick={() => moveItem(item.id, 1)}>↓</button>
              <button type="button" className="checklist-icon-btn" aria-label={`Remove “${item.text || 'item'}”`} onClick={() => setItems(items => items.filter(entry => entry.id !== item.id))}>×</button>
            </span>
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
        <span className="checklist-box add" aria-hidden="true">+</span>
        <input
          ref={newItemRef}
          value={newItemText}
          placeholder="Add an item"
          aria-label="New item"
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
          <p className="checklists-muted">Changes here show on every linked trip.</p>
        </div>
        <button type="button" className="checklist-delete-btn" onClick={onDelete}>Delete checklist</button>
      </section>
    </article>
  );
}
