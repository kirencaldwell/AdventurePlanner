import { useEffect, useRef, useState, type CSSProperties } from 'react';
import './Checklists.css';
import {
  CHECKLIST_ASSIGNMENTS_MIGRATION,
  CHECKLISTS_MIGRATION,
  isMissingAssignments,
  isMissingChecklistTables,
  linkChecklist,
  loadTripChecklists,
  setChecklistItemsAssignees,
  setChecklistItemsChecked,
  setTripChecklistRole,
  unlinkChecklist,
} from './checklists';
import {
  isItemDone,
  itemCheckIds,
  personCheckId,
  resolveItemPeople,
  roleKey,
  rolesInUse,
  type ItemPeople,
} from './checklistPeople';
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
import type { Checklist, ChecklistItem, Person, Trip, TripChecklist } from './types';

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
  const [overriding, setOverriding] = useState<{ checklistId: string; item: ChecklistItem; resolved: ItemPeople } | null>(null);
  // Whose steps to show: a person id, or '' for everyone. Remembered per trip
  // on this device; starts on the signed-in user's own person.
  const viewKey = `checklist-view:${trip.id}`;
  const [viewPersonId, setViewPersonIdState] = useState<string>(() => {
    try {
      const stored = localStorage.getItem(viewKey);
      if (stored !== null) return stored;
    } catch { /* private mode */ }
    return '';
  });
  const setViewPersonId = (id: string) => {
    setViewPersonIdState(id);
    try { localStorage.setItem(viewKey, id); } catch { /* private mode */ }
  };
  // List (one person or everyone) or side-by-side columns, one per person.
  // Columns only fit on wide screens; they're the default there.
  const isWide = useIsWide();
  const [layoutChoice, setLayoutChoiceState] = useState<'list' | 'columns' | null>(() => {
    try {
      const stored = localStorage.getItem(LAYOUT_KEY);
      if (stored === 'list' || stored === 'columns') return stored;
    } catch { /* private mode */ }
    return null;
  });
  const setLayoutChoice = (choice: 'list' | 'columns') => {
    setLayoutChoiceState(choice);
    try { localStorage.setItem(LAYOUT_KEY, choice); } catch { /* private mode */ }
  };
  const people = trip.people;
  const viewPerson = people.find(person => person.id === viewPersonId) ?? null;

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
  const roles: Record<string, string> = Object.assign({}, ...links.map(link => link.roles ?? {}));
  const openRoles = (() => {
    const seen = new Map<string, string>();
    shown.forEach(link => rolesInUse(link.checklist.items, people).forEach(role => {
      if (!seen.has(roleKey(role))) seen.set(roleKey(role), role);
    }));
    return [...seen.values()];
  })();

  /** Every step on this trip, in order, with who does it. */
  const steps = shown.flatMap(link => {
    let phase = '';
    return link.checklist.items.flatMap(item => {
      if (item.heading) {
        phase = item.text.trim();
        return [];
      }
      return [{ link, item, phase, resolved: resolveItemPeople(item, people, roles, link.assignments) }];
    });
  });
  const checkedSets = new Map(shown.map(link => [link.checklist.id, new Set(link.checkedItemIds)]));
  const nextFor = (personId: string) => steps.find(step =>
    step.resolved.personIds.includes(personId)
    && !isItemDone(step.item, step.resolved, checkedSets.get(step.link.checklist.id)!, personId));
  const usesAssignments = steps.some(step => step.resolved.personIds.length > 0 || step.resolved.unmatched.length > 0);
  const canUseColumns = isWide && people.length > 1 && usesAssignments;
  const columns = canUseColumns && (layoutChoice ?? 'columns') === 'columns';

  /** Sends an assignment or role change, queues it offline. Applies `local` right away. */
  const sendPeopleChange = async (
    action: ChecklistAction,
    local: (links: TripChecklist[]) => TripChecklist[],
    send: () => Promise<{ error: { code?: string; message: string } | null }>,
  ) => {
    const before = links;
    setLinks(local);
    if (!isOnline() || hasQueuedChecklistActions() || !await hasLiveSession()) {
      queueChecklistAction(action);
      void flushChecklistActions();
      return;
    }
    const { error } = await send();
    if (error && isNetworkError(error)) {
      queueChecklistAction(action);
      return;
    }
    if (error) {
      console.error('Failed to save checklist assignment:', error);
      setLinks(before);
      showToast(isMissingAssignments(error)
        ? `Assigning people needs a database update: run ${CHECKLIST_ASSIGNMENTS_MIGRATION} in Supabase.`
        : `Couldn't save that: ${error.message}`);
    }
  };

  const setAssignees = (checklistId: string, itemIds: string[], personIds: string[] | null) => sendPeopleChange(
    { type: 'assign', tripId: trip.id, checklistId, itemIds, personIds },
    previous => previous.map(link => {
      if (link.checklist.id !== checklistId) return link;
      const assignments = { ...(link.assignments ?? {}) };
      itemIds.forEach(id => { if (personIds) assignments[id] = personIds; else delete assignments[id]; });
      return { ...link, assignments };
    }),
    () => setChecklistItemsAssignees(trip.id, checklistId, itemIds, personIds),
  );

  const setRole = (role: string, personId: string | null) => sendPeopleChange(
    { type: 'role', tripId: trip.id, role, personId },
    previous => previous.map(link => {
      const next = { ...(link.roles ?? {}) };
      if (personId) next[roleKey(role)] = personId;
      else delete next[roleKey(role)];
      return { ...link, roles: next };
    }),
    () => setTripChecklistRole(trip.id, role, personId),
  );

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
    setLinks(previous => previous.some(entry => entry.checklist.id === checklist.id) ? previous : [...previous, { checklist, checkedItemIds: [], roles }]);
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
    setLinks(previous => [...previous, { checklist: created, checkedItemIds: [], roles }]);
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
    <div className={`trip-checklists ${columns ? 'columns' : ''}`}>
      <header className="trip-checklists-header">
        <h2>Checklists</h2>
        {canUseColumns && state === 'ready' && shown.length > 0 && (
          <div className="checklist-layout-toggle" role="group" aria-label="Layout">
            <button type="button" className={!columns ? 'selected' : ''} aria-pressed={!columns} onClick={() => setLayoutChoice('list')}>List</button>
            <button type="button" className={columns ? 'selected' : ''} aria-pressed={columns} onClick={() => setLayoutChoice('columns')}>Side by side</button>
          </div>
        )}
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
        <>
          {!columns && people.length > 1 && usesAssignments && (
            <div className="checklist-people-bar" role="group" aria-label="Whose steps to show">
              <button type="button" className={!viewPerson ? 'selected' : ''} aria-pressed={!viewPerson} onClick={() => setViewPersonId('')}>Everyone</button>
              {people.map(person => (
                <button
                  key={person.id}
                  type="button"
                  className={viewPerson?.id === person.id ? 'selected' : ''}
                  aria-pressed={viewPerson?.id === person.id}
                  onClick={() => setViewPersonId(person.id)}
                >{person.name || 'Unnamed'}{person.userId === userId ? ' (you)' : ''}</button>
              ))}
            </div>
          )}

          {openRoles.length > 0 && (
            <div className="checklist-roles">
              <span className="checklist-roles-label">Roles on this {trip.isTemplate ? 'template' : 'trip'}</span>
              {openRoles.map(role => (
                <label key={roleKey(role)} className={`checklist-role ${roles[roleKey(role)] && people.some(p => p.id === roles[roleKey(role)]) ? '' : 'unset'}`}>
                  <span>{role}</span>
                  <select
                    value={people.some(p => p.id === roles[roleKey(role)]) ? roles[roleKey(role)] : ''}
                    onChange={event => void setRole(role, event.target.value || null)}
                  >
                    <option value="">Choose…</option>
                    {people.map(person => <option key={person.id} value={person.id}>{person.name || 'Unnamed'}</option>)}
                  </select>
                </label>
              ))}
            </div>
          )}

          {columns ? (
            <PeopleColumns
              steps={steps}
              people={people}
              userId={userId}
              checkedSets={checkedSets}
              onCheck={(checklistId, ids, value) => void setChecked(checklistId, ids, value)}
              onAssign={step => setOverriding({ checklistId: step.link.checklist.id, item: step.item, resolved: step.resolved })}
            />
          ) : <>
          {usesAssignments && people.length > 0 && (
            <NextSteps
              people={people}
              viewPerson={viewPerson}
              nextFor={nextFor}
              onCheck={(checklistId, item, resolved, personId) =>
                void setChecked(checklistId, [resolved.perPerson ? personCheckId(item.id, personId) : item.id], true)}
            />
          )}

        <div className="trip-checklist-list">
          {shown.map(({ checklist, checkedItemIds, assignments }) => {
            const checked = new Set(checkedItemIds);
            const resolvedById = new Map(checklist.items.filter(item => !item.heading)
              .map(item => [item.id, resolveItemPeople(item, people, roles, assignments)]));
            const isShown = (item: ChecklistItem) => {
              if (!viewPerson) return true;
              const resolved = resolvedById.get(item.id)!;
              return resolved.personIds.length === 0 ? resolved.unmatched.length === 0 : resolved.personIds.includes(viewPerson.id);
            };
            // Group into phases, hiding phases with nothing to show.
            const groups: { heading: ChecklistItem | null; items: ChecklistItem[] }[] = [{ heading: null, items: [] }];
            checklist.items.forEach(item => {
              if (item.heading) groups.push({ heading: item, items: [] });
              else if (isShown(item)) groups[groups.length - 1].items.push(item);
            });
            const visibleItems = groups.flatMap(group => group.items);
            const doneOf = (items: ChecklistItem[], personId?: string) =>
              items.filter(item => isItemDone(item, resolvedById.get(item.id)!, checked, personId)).length;
            const done = doneOf(visibleItems, viewPerson?.id);
            const total = visibleItems.length;
            const allTotal = checklist.items.filter(item => !item.heading).length;
            const isMine = checklist.userId === userId;
            const allCheckIds = checklist.items.filter(item => !item.heading)
              .flatMap(item => itemCheckIds(item, resolvedById.get(item.id)!));
            return (
              <section key={checklist.id} className={`trip-checklist ${total > 0 && done === total ? 'complete' : ''}`}>
                <header className="trip-checklist-header">
                  <div className="trip-checklist-title">
                    <h3>{checklist.name || 'Untitled checklist'}</h3>
                    <span className="trip-checklist-count">{done} of {total}{viewPerson ? ` for ${viewPerson.name || 'them'}` : ''}</span>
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
                        {checkedItemIds.length > 0 && (
                          <button type="button" role="menuitem" onClick={() => {
                            setOpenMenuId(null);
                            void setChecked(checklist.id, [...new Set([...checkedItemIds, ...allCheckIds])], false);
                          }}>Uncheck all</button>
                        )}
                        {assignments && Object.keys(assignments).length > 0 && (
                          <button type="button" role="menuitem" onClick={() => {
                            setOpenMenuId(null);
                            void setAssignees(checklist.id, Object.keys(assignments), null);
                          }}>Reset who does what</button>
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
                {allTotal === 0 ? (
                  <p className="checklists-muted">
                    This checklist is empty.{' '}
                    {isMine && <button type="button" className="link-btn" onClick={() => onEditChecklist(checklist.id)}>Add items</button>}
                  </p>
                ) : total === 0 ? (
                  <p className="checklists-muted">Nothing here for {viewPerson?.name || 'them'}.</p>
                ) : (
                  groups.filter(group => group.items.length > 0).map(group => (
                    <div key={group.heading?.id ?? 'start'} className="trip-checklist-phase">
                      {group.heading && (
                        <h4 className="trip-checklist-phase-title">
                          <span>{group.heading.text || 'Untitled phase'}</span>
                          <PhaseProgress
                            items={group.items}
                            people={viewPerson ? [viewPerson] : people}
                            resolvedById={resolvedById}
                            checked={checked}
                          />
                        </h4>
                      )}
                      <ul className="trip-checklist-items">
                        {group.items.map(item => (
                          <TripChecklistRow
                            key={item.id}
                            item={item}
                            resolved={resolvedById.get(item.id)!}
                            people={people}
                            checked={checked}
                            viewPersonId={viewPerson?.id}
                            onCheck={(ids, value) => void setChecked(checklist.id, ids, value)}
                            onAssign={() => setOverriding({ checklistId: checklist.id, item, resolved: resolvedById.get(item.id)! })}
                          />
                        ))}
                      </ul>
                    </div>
                  ))
                )}
              </section>
            );
          })}
        </div>
          </>}
        </>
      )}

      {overriding && (
        <TripAssigneePicker
          item={overriding.item}
          resolved={overriding.resolved}
          people={people}
          onClose={() => setOverriding(null)}
          onSave={personIds => {
            void setAssignees(overriding.checklistId, [overriding.item.id], personIds);
            setOverriding(null);
          }}
        />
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

const LAYOUT_KEY = 'checklist-layout';
const WIDE_QUERY = '(min-width: 900px)';

/** True while the window is wide enough for side-by-side columns. */
function useIsWide() {
  const [wide, setWide] = useState(() => typeof window !== 'undefined' && window.matchMedia?.(WIDE_QUERY).matches);
  useEffect(() => {
    const query = window.matchMedia?.(WIDE_QUERY);
    if (!query) return;
    const update = () => setWide(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return wide;
}

const firstName = (person: Person) => (person.name || 'Unnamed').trim().split(/\s+/)[0];

interface NextStep {
  link: TripChecklist;
  item: ChecklistItem;
  phase: string;
  resolved: ItemPeople;
}

/** "Your next step" for the chosen person, and what everyone else is on. */
function NextSteps({
  people,
  viewPerson,
  nextFor,
  onCheck,
}: {
  people: Person[];
  viewPerson: Person | null;
  nextFor: (personId: string) => NextStep | undefined;
  onCheck: (checklistId: string, item: ChecklistItem, resolved: ItemPeople, personId: string) => void;
}) {
  const others = people.filter(person => person.id !== viewPerson?.id);
  const mine = viewPerson ? nextFor(viewPerson.id) : undefined;
  const where = (step: NextStep) => [step.link.checklist.name, step.phase].filter(Boolean).join(' · ');
  return (
    <section className="checklist-next" aria-label="Next steps">
      {viewPerson && (
        <div className="checklist-next-mine">
          <span className="checklist-next-label">{firstName(viewPerson)}’s next step</span>
          {mine ? (
            <label className="checklist-next-step">
              <input
                type="checkbox"
                checked={false}
                onChange={() => onCheck(mine.link.checklist.id, mine.item, mine.resolved, viewPerson.id)}
              />
              <span>
                <strong>{mine.item.text || 'Untitled item'}</strong>
                <small>{where(mine)}</small>
              </span>
            </label>
          ) : (
            <p className="checklist-next-done">All done 🎉</p>
          )}
        </div>
      )}
      {!viewPerson && <span className="checklist-next-label">Next steps</span>}
      {others.length > 0 && (
        <ul className="checklist-next-others">
          {others.map(person => {
            const step = nextFor(person.id);
            return (
              <li key={person.id}>
                <span className="checklist-next-person">{firstName(person)}</span>
                <span className="checklist-next-text">{step ? step.item.text || 'Untitled item' : 'All done'}</span>
                {step && <small>{where(step)}</small>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** Per-person progress in one phase, e.g. "Kiren 2/3 · Sam 1/1". */
function PhaseProgress({
  items,
  people,
  resolvedById,
  checked,
}: {
  items: ChecklistItem[];
  people: Person[];
  resolvedById: Map<string, ItemPeople>;
  checked: Set<string>;
}) {
  const parts = people.map(person => {
    const theirs = items.filter(item => resolvedById.get(item.id)!.personIds.includes(person.id));
    const done = theirs.filter(item => isItemDone(item, resolvedById.get(item.id)!, checked, person.id)).length;
    return { person, done, total: theirs.length };
  }).filter(part => part.total > 0);
  if (parts.length === 0) {
    const done = items.filter(item => isItemDone(item, resolvedById.get(item.id)!, checked)).length;
    return <span className="trip-checklist-phase-count">{done}/{items.length}</span>;
  }
  return (
    <span className="trip-checklist-phase-count">
      {parts.map(({ person, done, total }) => (
        <span key={person.id} className={done === total ? 'done' : ''}>{firstName(person)} {done}/{total}</span>
      ))}
    </span>
  );
}

function TripChecklistRow({
  item,
  resolved,
  people,
  checked,
  viewPersonId,
  onCheck,
  onAssign,
}: {
  item: ChecklistItem;
  resolved: ItemPeople;
  people: Person[];
  checked: Set<string>;
  viewPersonId?: string;
  onCheck: (ids: string[], checked: boolean) => void;
  onAssign: () => void;
}) {
  const byId = new Map(people.map(person => [person.id, person]));
  const doers = resolved.personIds.map(id => byId.get(id)!).filter(Boolean);
  const allDone = isItemDone(item, resolved, checked);
  const who = (
    <button
      type="button"
      className={`trip-checklist-who ${doers.length || resolved.unmatched.length ? '' : 'empty'} ${resolved.overridden ? 'overridden' : ''}`}
      onClick={onAssign}
      aria-label={`Who does “${item.text || 'item'}”`}
      title={resolved.overridden ? 'Changed for this trip' : 'Who does this'}
    >
      {doers.map(firstName).join(', ')}
      {resolved.unmatched.map(name => <span key={name} className="trip-checklist-who-unset">{doers.length ? ', ' : ''}{name}?</span>)}
      {doers.length > 1 && !resolved.perPerson && <span className="trip-checklist-who-mode"> · any one</span>}
      {!doers.length && !resolved.unmatched.length && '+ Who'}
    </button>
  );

  if (!resolved.perPerson) {
    return (
      <li className="trip-checklist-row">
        <label className={checked.has(item.id) ? 'checked' : ''}>
          <input
            type="checkbox"
            checked={checked.has(item.id)}
            onChange={event => onCheck([item.id], event.target.checked)}
          />
          <span>{item.text || 'Untitled item'}</span>
        </label>
        {who}
      </li>
    );
  }

  // A check mark per person; in one person's view, only theirs.
  const shownPeople = viewPersonId ? doers.filter(person => person.id === viewPersonId) : doers;
  const single = shownPeople.length === 1;
  return (
    <li className={`trip-checklist-row per-person ${allDone ? 'all-done' : ''}`}>
      {single ? (
        <label className={checked.has(personCheckId(item.id, shownPeople[0].id)) ? 'checked' : ''}>
          <input
            type="checkbox"
            checked={checked.has(personCheckId(item.id, shownPeople[0].id))}
            onChange={event => onCheck([personCheckId(item.id, shownPeople[0].id)], event.target.checked)}
          />
          <span>{item.text || 'Untitled item'}</span>
        </label>
      ) : (
        <div className="trip-checklist-per-person">
          <span className={`trip-checklist-per-person-text ${allDone ? 'checked' : ''}`}>{item.text || 'Untitled item'}</span>
          <div className="trip-checklist-person-checks">
            {shownPeople.map(person => {
              const id = personCheckId(item.id, person.id);
              return (
                <label key={person.id} className={`trip-checklist-person-check ${checked.has(id) ? 'checked' : ''}`}>
                  <input type="checkbox" checked={checked.has(id)} onChange={event => onCheck([id], event.target.checked)} />
                  <span>{firstName(person)}</span>
                </label>
              );
            })}
          </div>
        </div>
      )}
      {who}
    </li>
  );
}

/** Changes who does one step on this trip only. */
function TripAssigneePicker({
  item,
  resolved,
  people,
  onSave,
  onClose,
}: {
  item: ChecklistItem;
  resolved: ItemPeople;
  people: Person[];
  /** Person ids for this trip, or null to use the checklist's own choice. */
  onSave: (personIds: string[] | null) => void;
  onClose: () => void;
}) {
  const [chosen, setChosen] = useState<string[]>(resolved.personIds);
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    dialogRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const defaults = item.assignees?.length ? item.assignees.join(', ') : 'nobody';
  return (
    <div className="app-dialog-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div ref={dialogRef} className="app-dialog assignee-picker" role="dialog" aria-modal="true" aria-labelledby="trip-assignee-title">
        <h2 id="trip-assignee-title">Who does this on this trip?</h2>
        <p className="app-dialog-message assignee-picker-item">{item.text || 'Untitled item'}</p>
        {people.length === 0 ? (
          <p className="checklists-muted">Add people to this trip first, from the people menu at the top of the trip.</p>
        ) : (
          <div className="assignee-chips" role="group" aria-label="People on this trip">
            {people.map(person => {
              const on = chosen.includes(person.id);
              return (
                <button
                  key={person.id}
                  type="button"
                  className={`assignee-chip ${on ? 'selected' : ''}`}
                  aria-pressed={on}
                  onClick={() => setChosen(current => on ? current.filter(id => id !== person.id) : [...current, person.id])}
                >{person.name || 'Unnamed'}</button>
              );
            })}
          </div>
        )}
        <p className="checklists-muted assignee-picker-help">
          The checklist says: {defaults}{item.assignees && item.assignees.length > 1 ? ` (${item.mode === 'any' ? 'any one checks it off' : 'each person checks it off'})` : ''}.
          {resolved.overridden ? ' This trip uses its own choice.' : ''} Changes here are for this trip only.
        </p>
        <div className="app-dialog-actions">
          {resolved.overridden && (
            <button type="button" className="app-dialog-cancel" onClick={() => onSave(null)}>Use the checklist’s choice</button>
          )}
          <button type="button" className="app-dialog-cancel" onClick={onClose}>Cancel</button>
          <button type="button" className="app-dialog-confirm" onClick={() => onSave(chosen)}>Save</button>
        </div>
      </div>
    </div>
  );
}

/** Every person's steps side by side, plus a column for steps nobody has yet. */
function PeopleColumns({
  steps,
  people,
  userId,
  checkedSets,
  onCheck,
  onAssign,
}: {
  steps: NextStep[];
  people: Person[];
  userId: string;
  checkedSets: Map<string, Set<string>>;
  onCheck: (checklistId: string, ids: string[], checked: boolean) => void;
  onAssign: (step: NextStep) => void;
}) {
  const byId = new Map(people.map(person => [person.id, person]));
  const checkIdFor = (step: NextStep, personId?: string) =>
    personId && step.resolved.perPerson ? personCheckId(step.item.id, personId) : step.item.id;
  const isDone = (step: NextStep, personId?: string) =>
    isItemDone(step.item, step.resolved, checkedSets.get(step.link.checklist.id)!, personId);
  const unassigned = steps.filter(step => step.resolved.personIds.length === 0);
  const columns: { key: string; title: string; person: Person | null; steps: NextStep[] }[] = [
    ...people.map(person => ({
      key: person.id,
      title: `${person.name || 'Unnamed'}${person.userId === userId ? ' (you)' : ''}`,
      person,
      steps: steps.filter(step => step.resolved.personIds.includes(person.id)),
    })),
    ...(unassigned.length ? [{ key: 'nobody', title: 'Not assigned yet', person: null, steps: unassigned }] : []),
  ];

  return (
    <div className="checklist-columns" style={{ '--column-count': columns.length } as CSSProperties}>
      {columns.map(column => {
        const personId = column.person?.id;
        const done = column.steps.filter(step => isDone(step, personId)).length;
        const total = column.steps.length;
        const next = column.steps.find(step => !isDone(step, personId));
        // Group by checklist, then phase, keeping trip order.
        const groups: { key: string; checklist: string; phase: string; steps: NextStep[] }[] = [];
        column.steps.forEach(step => {
          const key = `${step.link.checklist.id}|${step.phase}`;
          const last = groups[groups.length - 1];
          if (last?.key === key) last.steps.push(step);
          else groups.push({ key, checklist: step.link.checklist.name || 'Untitled checklist', phase: step.phase, steps: [step] });
        });
        return (
          <section
            key={column.key}
            className={`checklist-column ${column.person ? '' : 'nobody'} ${total > 0 && done === total ? 'complete' : ''}`}
            aria-label={column.title}
          >
            <header className="checklist-column-header">
              <h3>{column.title}</h3>
              <span className="trip-checklist-count">{total === 0 ? 'Nothing assigned' : done === total ? 'All done 🎉' : `${done} of ${total}`}</span>
            </header>
            {total > 0 && column.person && (
              <div className="trip-checklist-progress" aria-hidden="true">
                <span style={{ width: `${(done / total) * 100}%` }} />
              </div>
            )}
            {groups.map((group, index) => (
              <div key={`${group.key}-${index}`} className="checklist-column-group">
                {(index === 0 || groups[index - 1].steps[0].link !== group.steps[0].link) && (
                  <h4 className="checklist-column-checklist">{group.checklist}</h4>
                )}
                {group.phase && <h5 className="checklist-column-phase">{group.phase}</h5>}
                <ul className="trip-checklist-items">
                  {group.steps.map(step => {
                    const id = checkIdFor(step, personId);
                    const checked = checkedSets.get(step.link.checklist.id)!.has(id);
                    const others = step.resolved.personIds.filter(other => other !== personId)
                      .map(other => byId.get(other)).filter((other): other is Person => Boolean(other));
                    const label = column.person
                      ? others.length
                        ? `${step.resolved.perPerson ? 'with' : 'or'} ${others.map(firstName).join(', ')}`
                        : ''
                      : step.resolved.unmatched.length
                        ? step.resolved.unmatched.map(name => `${name}?`).join(', ')
                        : '+ Who';
                    return (
                      <li key={step.item.id} className={`trip-checklist-row ${step === next && column.person ? 'next' : ''}`}>
                        <label className={checked ? 'checked' : ''}>
                          <input type="checkbox" checked={checked} onChange={event => onCheck(step.link.checklist.id, [id], event.target.checked)} />
                          <span>{step.item.text || 'Untitled item'}</span>
                        </label>
                        <button
                          type="button"
                          className={`trip-checklist-who ${label ? '' : 'quiet'} ${column.person ? '' : 'empty'} ${step.resolved.overridden ? 'overridden' : ''}`}
                          onClick={() => onAssign(step)}
                          aria-label={`Who does “${step.item.text || 'item'}”`}
                          title={step.resolved.overridden ? 'Changed for this trip' : 'Who does this'}
                        >{label || '⇄'}</button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </section>
        );
      })}
    </div>
  );
}
