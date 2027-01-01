import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { Dispatch, FormEvent, SetStateAction } from 'react';
import { DEFAULT_STATUSES } from './constants';
import { calcPersonPackingStats, formatWeight, renderTextWithLinks, toOz } from './tripUtils';
import type { Category, GearClosetItem, Item, NewItemOptions, PackedIn, Person, StatusId, Trip } from './types';
import { allCopies, canPackIn, carrierOf, chainOf, cleanPlaceName, directContents, hasOwnPackedIn, nestedContents, packedInFor, parentOf, placesOf, type ChainStep, type ItemCopy } from './packedIn';
import { personColorStyle } from './personColors';
import './PackingListTab.css';

interface PackingListTabProps {
  activeCategory: Category;
  setCopyListModalOpen: Dispatch<SetStateAction<boolean>>;
  deleteCategory: (id: string) => Promise<void>;
  addItem: (categoryId: string, name: string, options?: NewItemOptions) => void;
  currentTrip: Trip;
  currentUserId?: string;
  gearCloset: GearClosetItem[];
  toggleGroupGear: (categoryId: string, itemId: string, isGroupGear: boolean) => void;
  setItemAssignment: (categoryId: string, itemId: string, field: "broughtByPersonId" | "carriedByPersonId", personId: string | undefined) => void;
  toggleForPerson: (categoryId: string, itemId: string, personId: string, isSelected: boolean) => void;
  deleteItem: (categoryId: string, itemId: string) => void;
  updateStatus: (categoryId: string, itemId: string, personId: string, statusId: StatusId) => void;
  setPersonCarriedBy: (categoryId: string, itemId: string, personId: string, carrierId: string | undefined) => void;
  setPackedIn: (categoryId: string, itemId: string, personId: string | null, pick: PackedIn | null) => void;
  updatePersonQuantity: (categoryId: string, itemId: string, personId: string, quantity: number) => void;
  setClosetPickerCategoryId: Dispatch<SetStateAction<string | null>>;
  setClosetPickerItemId: Dispatch<SetStateAction<string | null>>;
  setClosetPickerPersonId: Dispatch<SetStateAction<string | null>>;
  setClosetPickerOpen: Dispatch<SetStateAction<boolean>>;
  togglePersonGearWeightType: (categoryId: string, itemId: string, personId: string, targetType: "worn" | "food") => void;
  removePersonGearLink: (categoryId: string, itemId: string, personId: string) => void;
  bulkStatusValue: string;
  setBulkStatusValue: Dispatch<SetStateAction<string>>;
  setAllTabStatus: (categoryId: string, statusId: string) => void;
  resetTab: (categoryId: string) => Promise<void>;
}

// Statuses that count as packed
const PACKED_STATUSES: StatusId[] = ['fully-packed', 'in-car'];

// One-tap statuses shown on every row; the rest live behind "More"
const QUICK_STATUSES: { id: StatusId; label: string }[] = [
  { id: 'not-packed', label: 'Not packed' },
  { id: 'set-aside', label: 'Set aside' },
  { id: 'fully-packed', label: 'Packed' },
  { id: 'in-car', label: 'In car' },
];

const statusLabel = (statusId: StatusId) =>
  DEFAULT_STATUSES.find(s => s.id === statusId)?.label || statusId;

const getStatus = (item: Item, personId: string): StatusId =>
  item.personStatuses[personId] || 'not-packed';

const getQuantity = (item: Item, personId: string) =>
  item.personQuantities?.[personId] ?? (item.quantity ?? 1);

// Weight shown for one person's copy of an item: their linked gear, then the list's closet item, then the item itself
const getWeightOz = (item: Item, personId: string | undefined, gearCloset: GearClosetItem[]) => {
  const personGear = personId ? item.personGearItems?.[personId] : undefined;
  const closetItem = gearCloset.find(g => g.id === (personGear?.gearClosetItemId || item.gearClosetItemId));
  const weight = personGear?.weight ?? closetItem?.weight ?? item.weight;
  if (weight === undefined || weight === null || weight === '') return null;
  return toOz(weight, personGear?.weightUnit ?? closetItem?.weightUnit ?? item.weightUnit);
};

export function PackingListTab({
  activeCategory,
  setCopyListModalOpen,
  deleteCategory,
  addItem,
  currentTrip,
  currentUserId,
  gearCloset,
  toggleGroupGear,
  setItemAssignment,
  toggleForPerson,
  deleteItem,
  updateStatus,
  setPersonCarriedBy,
  setPackedIn,
  updatePersonQuantity,
  setClosetPickerCategoryId,
  setClosetPickerItemId,
  setClosetPickerPersonId,
  setClosetPickerOpen,
  togglePersonGearWeightType,
  removePersonGearLink,
  bulkStatusValue,
  setBulkStatusValue,
  setAllTabStatus,
  resetTab,
}: PackingListTabProps) {
  const people = currentTrip.people;
  const [chosenPersonId, setChosenPersonId] = useState<string | null>(null);
  const [openItemId, setOpenItemId] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [showSkipped, setShowSkipped] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const switcherRef = useRef<HTMLDivElement>(null);
  const [switcherStuck, setSwitcherStuck] = useState(false);
  // List (one person at a time) or side-by-side columns, one per person.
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
  const canUseColumns = isWide && people.length > 1;
  const columns = canUseColumns && (layoutChoice ?? 'columns') === 'columns';

  // Default to the signed-in user's own list, then the first packer
  const person: Person | undefined =
    people.find(p => p.id === chosenPersonId) ||
    people.find(p => currentUserId && p.userId === currentUserId) ||
    people[0];

  const openItem = activeCategory.items.find(i => i.id === openItemId) || null;

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  // Shade the person row once it is pinned under the trip tabs
  const pinSwitcher = people.length > 1 && !columns;
  useEffect(() => {
    const el = switcherRef.current;
    if (!pinSwitcher || !el) {
      setSwitcherStuck(false);
      return;
    }
    const check = () => {
      const pinnedTop = parseFloat(getComputedStyle(el).top) || 0;
      setSwitcherStuck(el.getBoundingClientRect().top <= pinnedTop + 1 && window.scrollY > 0);
    };
    check();
    window.addEventListener('scroll', check, { passive: true });
    window.addEventListener('resize', check);
    return () => {
      window.removeEventListener('scroll', check);
      window.removeEventListener('resize', check);
    };
  }, [pinSwitcher]);

  const personStats = person
    ? calcPersonPackingStats(currentTrip, activeCategory.id, gearCloset).find(s => s.personId === person.id)
    : undefined;
  const allStats = calcPersonPackingStats(currentTrip, activeCategory.id, gearCloset);

  // Rows stay in place when their status changes, so a mis-tap is easy to undo; only "not bringing" is tucked away
  const bringing = person
    ? activeCategory.items.filter(item => getStatus(item, person.id) !== 'not-bringing')
    : activeCategory.items;
  const skipped = person ? activeCategory.items.filter(item => getStatus(item, person.id) === 'not-bringing') : [];

  const openClosetPicker = (itemId: string | null, personId: string | null) => {
    setClosetPickerCategoryId(activeCategory.id);
    setClosetPickerItemId(itemId);
    setClosetPickerPersonId(personId);
    setClosetPickerOpen(true);
  };

  const personName = (id?: string) => people.find(p => p.id === id)?.name;

  // Every copy someone is bringing, for "N inside" counts
  const copies = useMemo(() => allCopies(currentTrip), [currentTrip]);

  const renderRow = (item: Item, person: Person | undefined, inColumn = false) => {
    const status = person ? getStatus(item, person.id) : 'not-packed';
    const qty = person ? getQuantity(item, person.id) : 1;
    const weightOz = getWeightOz(item, person?.id, gearCloset);
    const linkedGear = person ? item.personGearItems?.[person.id] : undefined;
    const carrier = person ? personName(item.personCarriedBy?.[person.id]) : undefined;
    const isPacked = PACKED_STATUSES.includes(status);
    const isSkipped = status === 'not-bringing';
    // Statuses behind "More" get a pill so they're visible without opening the menu
    const showPill = person && !QUICK_STATUSES.some(s => s.id === status);

    const meta: string[] = [];
    if (weightOz !== null) meta.push(formatWeight(weightOz * qty));
    if (!isSkipped && qty > 1) meta.push(`×${qty}`);
    if (linkedGear) meta.push(`🏷 ${linkedGear.name}`);
    if (!isSkipped && carrier) meta.push(`Carried by ${carrier}`);
    if (item.isGroupGear) {
      const bringer = personName(item.broughtByPersonId);
      meta.push(bringer ? `Group · ${bringer} brings` : 'Group gear');
    }

    // Where this copy is packed, and how many things are packed in it
    const parent = person && !isSkipped ? parentOf(currentTrip, item, person.id) : null;
    const insideCount = person && !isSkipped
      ? directContents(currentTrip, { itemId: item.id, personId: person.id }, copies).length
      : 0;

    return (
      <li key={item.id} className={`pk-row ${isPacked || isSkipped ? 'pk-row-done' : ''}`}>
        <button
          type="button"
          className="pk-row-main"
          onClick={() => {
            // The details sheet is for one person's copy, so a column picks its person
            if (inColumn && person) setChosenPersonId(person.id);
            setOpenItemId(item.id);
          }}
          title="Show details"
        >
          <span className="pk-row-text">
            <span className="pk-row-name">{item.name}</span>
            {meta.length > 0 && (
              <span className="pk-row-meta">
                {meta.map(m => <span key={m}>{m}</span>)}
              </span>
            )}
            {(parent || insideCount > 0) && (
              <span className="pk-row-tags">
                {parent && (
                  <span className="pk-tag">
                    <PackedInIcon />
                    in {stepName(parent, person?.id, people)}
                  </span>
                )}
                {insideCount > 0 && <span className="pk-tag pk-tag-inside">{insideCount} inside</span>}
              </span>
            )}
          </span>
          {showPill && <span className={`pk-pill pk-status-${status}`}>{statusLabel(status)}</span>}
          <span className="pk-chevron" aria-hidden="true">›</span>
        </button>
        {person && (
          <StatusStrip
            itemName={item.name}
            status={status}
            onChange={statusId => updateStatus(activeCategory.id, item.id, person.id, statusId)}
          />
        )}
      </li>
    );
  };

  // With 2+ packers each person's list gets their own background color
  const tinted = people.length > 1 && Boolean(person);

  const summaryParts: string[] = [];
  if (person && personStats && !columns) {
    summaryParts.push(`${personStats.packedCount} of ${personStats.totalCount} packed`);
    if (personStats.plannedWeightOz > 0) {
      const breakdown = [
        personStats.baseWeightOz > 0 ? `base ${formatWeight(personStats.baseWeightOz)}` : null,
        personStats.wornWeightOz > 0 ? `worn ${formatWeight(personStats.wornWeightOz)}` : null,
        personStats.foodWeightOz > 0 ? `food ${formatWeight(personStats.foodWeightOz)}` : null,
      ].filter(Boolean);
      summaryParts.push(`${formatWeight(personStats.plannedWeightOz)}${breakdown.length > 1 ? ` (${breakdown.join(', ')})` : ''}`);
    }
  } else {
    summaryParts.push(`${activeCategory.items.length} ${activeCategory.items.length === 1 ? 'item' : 'items'}`);
  }

  return (
    <div className={`pk-view${columns ? ' columns' : ''}`}>
      <div
        className={`pk-card${tinted && !columns ? ' pk-tinted' : ''}`}
        style={tinted && !columns ? personColorStyle(people, person?.id) : undefined}
      >
        <header className="pk-head">
          <div className="pk-title-row">
            <div className="pk-title">
              <h2>{activeCategory.name}</h2>
              <p className="pk-summary">
                {summaryParts.join(' · ')}
                {person && people.length > 1 && !columns && <> for {person.name}</>}
              </p>
            </div>
            {canUseColumns && (
              <div className="pk-layout-toggle" role="group" aria-label="Layout">
                <button type="button" className={!columns ? 'selected' : ''} aria-pressed={!columns} onClick={() => setLayoutChoice('list')}>List</button>
                <button type="button" className={columns ? 'selected' : ''} aria-pressed={columns} onClick={() => setLayoutChoice('columns')}>Side by side</button>
              </div>
            )}
            <div className="pk-menu" ref={menuRef}>
              <button
                type="button"
                className="pk-menu-btn"
                aria-label="List actions"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen(open => !open)}
              >
                ⋯
              </button>
              {menuOpen && (
                <div className="pk-menu-panel" role="menu">
                  <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); openClosetPicker(null, null); }}>
                    Add from gear closet
                  </button>
                  <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); setCopyListModalOpen(true); }}>
                    Copy to another trip
                  </button>
                  {people.length > 0 && (
                    <div className="pk-menu-bulk">
                      <label htmlFor="pk-bulk-status">Set every item for everyone to</label>
                      <div className="pk-menu-bulk-row">
                        <select
                          id="pk-bulk-status"
                          value={bulkStatusValue}
                          onChange={e => setBulkStatusValue(e.target.value)}
                        >
                          <option value="">Choose a status…</option>
                          {DEFAULT_STATUSES.map(s => (
                            <option key={s.id} value={s.id}>{s.label}</option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="pk-menu-apply"
                          disabled={!bulkStatusValue}
                          onClick={() => {
                            setAllTabStatus(activeCategory.id, bulkStatusValue);
                            setBulkStatusValue('');
                            setMenuOpen(false);
                          }}
                        >
                          Apply
                        </button>
                      </div>
                    </div>
                  )}
                  {people.length > 0 && (
                    <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); void resetTab(activeCategory.id); }}>
                      Reset to not packed
                    </button>
                  )}
                  <button type="button" role="menuitem" className="pk-menu-danger" onClick={() => { setMenuOpen(false); void deleteCategory(activeCategory.id); }}>
                    Delete this list
                  </button>
                </div>
              )}
            </div>
          </div>
        </header>

        {columns ? (
          <div className="pk-columns" style={{ '--column-count': people.length } as CSSProperties}>
            {people.map(p => {
              const stats = allStats.find(s => s.personId === p.id);
              const columnBringing = activeCategory.items.filter(item => getStatus(item, p.id) !== 'not-bringing');
              const columnSkipped = activeCategory.items.filter(item => getStatus(item, p.id) === 'not-bringing');
              const complete = stats && stats.totalCount > 0 && stats.packedCount === stats.totalCount;
              return (
                <section
                  key={p.id}
                  className={`pk-column pk-tinted${complete ? ' complete' : ''}`}
                  style={personColorStyle(people, p.id)}
                  aria-label={`${p.name}'s list`}
                >
                  <header className="pk-column-head">
                    <span className="pk-avatar" aria-hidden="true">{p.name.trim().charAt(0).toUpperCase() || '?'}</span>
                    <h3>{p.name || 'Unnamed'}{currentUserId && p.userId === currentUserId ? ' (you)' : ''}</h3>
                    {stats && (
                      <span className="pk-person-count">
                        {stats.totalCount === 0 ? 'Nothing' : complete ? 'All packed' : `${stats.packedCount}/${stats.totalCount}`}
                      </span>
                    )}
                  </header>
                  {stats && stats.totalCount > 0 && (
                    <div className="pk-progress" aria-hidden="true">
                      <span style={{ width: `${stats.packedPercent}%` }} />
                    </div>
                  )}
                  {stats && stats.plannedWeightOz > 0 && (
                    <p className="pk-column-weight">{formatWeight(stats.plannedWeightOz)}</p>
                  )}
                  {columnBringing.length > 0 ? (
                    <ul className="pk-list">{columnBringing.map(item => renderRow(item, p, true))}</ul>
                  ) : (
                    <p className="pk-empty">
                      {activeCategory.items.length === 0 ? 'This list is empty.' : `${p.name || 'They'} isn't bringing anything here.`}
                    </p>
                  )}
                  {columnSkipped.length > 0 && (
                    <section className="pk-section">
                      <button type="button" className="pk-section-toggle" aria-expanded={showSkipped} onClick={() => setShowSkipped(v => !v)}>
                        <span aria-hidden="true">{showSkipped ? '▾' : '▸'}</span> Not bringing ({columnSkipped.length})
                      </button>
                      {showSkipped && <ul className="pk-list">{columnSkipped.map(item => renderRow(item, p, true))}</ul>}
                    </section>
                  )}
                </section>
              );
            })}
          </div>
        ) : <>
        {(pinSwitcher || (person && personStats && personStats.totalCount > 0)) && (
          <div
            ref={switcherRef}
            className={`pk-switcher${pinSwitcher ? ' pinned' : ''}${switcherStuck ? ' stuck' : ''}`}
          >
            {people.length > 1 && (
              <div className="pk-people" role="tablist" aria-label="Whose list">
                {people.map(p => {
                  const stats = allStats.find(s => s.personId === p.id);
                  const isActive = p.id === person?.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      className={`pk-person ${isActive ? 'active' : ''}`}
                      style={personColorStyle(people, p.id)}
                      onClick={() => setChosenPersonId(p.id)}
                    >
                      <span className="pk-avatar" aria-hidden="true">{p.name.trim().charAt(0).toUpperCase() || '?'}</span>
                      <span>{p.name}</span>
                      {stats && <span className="pk-person-count">{stats.packedCount}/{stats.totalCount}</span>}
                    </button>
                  );
                })}
              </div>
            )}

            {person && personStats && personStats.totalCount > 0 && (
              <div className="pk-progress" aria-hidden="true">
                <span style={{ width: `${personStats.packedPercent}%` }} />
              </div>
            )}
          </div>
        )}

        {bringing.length > 0 ? (
          <ul className="pk-list">{bringing.map(item => renderRow(item, person))}</ul>
        ) : (
          <p className="pk-empty">
            {activeCategory.items.length === 0
              ? 'This list is empty. Tap + to add the first item.'
              : `${person && people.length > 1 ? `${person.name} isn't` : "You're not"} bringing anything on this list.`}
          </p>
        )}

        {skipped.length > 0 && (
          <section className="pk-section">
            <button type="button" className="pk-section-toggle" aria-expanded={showSkipped} onClick={() => setShowSkipped(v => !v)}>
              <span aria-hidden="true">{showSkipped ? '▾' : '▸'}</span> Not bringing ({skipped.length})
            </button>
            {showSkipped && <ul className="pk-list">{skipped.map(item => renderRow(item, person))}</ul>}
          </section>
        )}
        </>}
      </div>

      {!openItem && !addOpen && (
        <button type="button" className="pk-fab" aria-label="Add an item" title="Add an item" onClick={() => setAddOpen(true)}>
          <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true">
            <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
          </svg>
        </button>
      )}

      {addOpen && (
        <AddItemSheet
          listName={activeCategory.name}
          person={columns ? undefined : person}
          showPersonName={people.length > 1 && !columns}
          gearCloset={gearCloset}
          onAdd={(name, options) => addItem(activeCategory.id, name, options)}
          onClose={() => setAddOpen(false)}
        />
      )}

      {openItem && (
        <ItemSheet
          item={openItem}
          person={person}
          people={people}
          gearCloset={gearCloset}
          onClose={() => setOpenItemId(null)}
          onStatus={statusId => person && updateStatus(activeCategory.id, openItem.id, person.id, statusId)}
          onQuantity={qty => person && updatePersonQuantity(activeCategory.id, openItem.id, person.id, qty)}
          onCarrier={carrierId => person && setPersonCarriedBy(activeCategory.id, openItem.id, person.id, carrierId)}
          trip={currentTrip}
          onPackedIn={(personId, pick) => setPackedIn(activeCategory.id, openItem.id, personId, pick)}
          onOpenItem={itemId => {
            // Items on other lists open on their own list's tab
            if (activeCategory.items.some(i => i.id === itemId)) setOpenItemId(itemId);
          }}
          onLinkGear={() => person && openClosetPicker(openItem.id, person.id)}
          onUnlinkGear={() => person && removePersonGearLink(activeCategory.id, openItem.id, person.id)}
          onWeightType={target => person && togglePersonGearWeightType(activeCategory.id, openItem.id, person.id, target)}
          onGroupGear={isGroup => toggleGroupGear(activeCategory.id, openItem.id, isGroup)}
          onAssignment={(field, personId) => setItemAssignment(activeCategory.id, openItem.id, field, personId)}
          onForPerson={(personId, selected) => toggleForPerson(activeCategory.id, openItem.id, personId, selected)}
          onDelete={() => {
            deleteItem(activeCategory.id, openItem.id);
            setOpenItemId(null);
          }}
        />
      )}
    </div>
  );
}

const LAYOUT_KEY = 'packing-layout';
const WIDE_QUERY = '(min-width: 900px)';

/** True while the window is wide enough for side-by-side columns. */
function useIsWide() {
  const [wide, setWide] = useState(() => typeof window !== 'undefined' && Boolean(window.matchMedia?.(WIDE_QUERY).matches));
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

interface StatusStripProps {
  itemName: string;
  status: StatusId;
  onChange: (statusId: StatusId) => void;
}

export function StatusStrip({ itemName, status, onChange }: StatusStripProps) {
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const isQuick = QUICK_STATUSES.some(s => s.id === status);
  const moreStatuses = DEFAULT_STATUSES.filter(s => !QUICK_STATUSES.some(q => q.id === s.id));

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) setMoreOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [moreOpen]);

  return (
    <div className="pk-strip" role="group" aria-label={`Status of ${itemName}`}>
      {QUICK_STATUSES.map(s => (
        <button
          key={s.id}
          type="button"
          className={`pk-strip-btn ${status === s.id ? `active pk-status-${s.id}` : ''}`}
          aria-pressed={status === s.id}
          onClick={() => onChange(s.id)}
        >
          {s.label}
        </button>
      ))}
      <div className="pk-strip-more" ref={moreRef}>
        <button
          type="button"
          className={`pk-strip-btn ${!isQuick ? `active pk-status-${status}` : ''}`}
          aria-haspopup="menu"
          aria-expanded={moreOpen}
          aria-label={isQuick ? 'More statuses' : `${statusLabel(status)}, more statuses`}
          onClick={() => setMoreOpen(open => !open)}
        >
          ⋯
        </button>
        {moreOpen && (
          <div className="pk-menu-panel pk-strip-menu" role="menu">
            {moreStatuses.map(s => (
              <button
                key={s.id}
                type="button"
                role="menuitem"
                className={status === s.id ? 'active' : ''}
                onClick={() => {
                  onChange(s.id);
                  setMoreOpen(false);
                }}
              >
                <span className={`pk-dot pk-status-${s.id}`} aria-hidden="true" />
                {s.label}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// Height of the on-screen keyboard (or anything else covering the bottom of the window), so sheets can sit above it
function useKeyboardInset() {
  const [inset, setInset] = useState(0);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const update = () => {
      setInset(Math.max(0, Math.round(window.innerHeight - viewport.height - viewport.offsetTop)));
    };
    update();
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    return () => {
      viewport.removeEventListener('resize', update);
      viewport.removeEventListener('scroll', update);
    };
  }, []);
  return inset;
}

interface AddItemSheetProps {
  listName: string;
  person?: Person;
  showPersonName: boolean;
  gearCloset: GearClosetItem[];
  onAdd: (name: string, options: NewItemOptions) => void;
  onClose: () => void;
}

function AddItemSheet({ listName, person, showPersonName, gearCloset, onAdd, onClose }: AddItemSheetProps) {
  const [name, setName] = useState('');
  const [statusId, setStatusId] = useState<StatusId>('not-packed');
  const [gearItem, setGearItem] = useState<GearClosetItem | null>(null);
  const [lastAdded, setLastAdded] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const onCloseRef = useRef(onClose);
  const keyboardInset = useKeyboardInset();

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    inputRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  // Closet items whose name or description matches what's typed
  const query = name.trim().toLowerCase();
  const matches = !gearItem && query.length > 0
    ? gearCloset
        .filter(g => g.name.toLowerCase().includes(query) || (g.description || '').toLowerCase().includes(query))
        .slice(0, 4)
    : [];

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    onAdd(trimmed, {
      personId: person?.id,
      statusId: person ? statusId : undefined,
      gearItem: gearItem || undefined,
    });
    setLastAdded(trimmed);
    setName('');
    setGearItem(null);
    setStatusId('not-packed');
    inputRef.current?.focus();
  };

  const gearWeight = gearItem && gearItem.weight !== undefined && gearItem.weight !== ''
    ? formatWeight(toOz(gearItem.weight, gearItem.weightUnit))
    : null;

  return (
    <div className="pk-sheet-scrim pk-add-scrim" style={{ paddingBottom: keyboardInset }} onClick={onClose}>
      <form
        className="pk-sheet pk-add-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="pk-add-title"
        onClick={e => e.stopPropagation()}
        onSubmit={submit}
      >
        <div className="pk-sheet-head">
          <div>
            <h3 id="pk-add-title">Add to {listName}</h3>
            <p className="pk-summary" aria-live="polite">
              {lastAdded ? <>Added “{lastAdded}”. Add another, or tap Done.</> : showPersonName && person ? `On ${person.name}'s list` : '\u00a0'}
            </p>
          </div>
          <button type="button" className="pk-sheet-done" onClick={onClose}>Done</button>
        </div>

        <div className="pk-add-name">
          <input
            ref={inputRef}
            type="text"
            aria-label="Item name"
            placeholder="What are you bringing?"
            autoComplete="off"
            enterKeyHint="done"
            value={name}
            onChange={e => setName(e.target.value)}
          />
          <button type="submit" className="pk-add-submit" disabled={!name.trim()}>Add</button>
        </div>

        {person && (
          <div className="pk-field">
            <span className="pk-label">Status</span>
            <div className="pk-strip pk-add-strip" role="group" aria-label="Status">
              {QUICK_STATUSES.map(s => (
                <button
                  key={s.id}
                  type="button"
                  className={`pk-strip-btn ${statusId === s.id ? `active pk-status-${s.id}` : ''}`}
                  aria-pressed={statusId === s.id}
                  onClick={() => setStatusId(s.id)}
                >
                  {s.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {gearCloset.length > 0 && (
          <div className="pk-field">
            <span className="pk-label">Gear closet</span>
            {gearItem ? (
              <div className="pk-add-gear-linked">
                <span className="pk-add-gear-text">
                  <strong>🏷 {gearItem.name}</strong>
                  {gearWeight && <span>{gearWeight}</span>}
                </span>
                <button type="button" onClick={() => setGearItem(null)}>Unlink</button>
              </div>
            ) : matches.length > 0 ? (
              <div className="pk-add-gear-list">
                {matches.map(g => (
                  <button
                    key={g.id}
                    type="button"
                    className="pk-add-gear-option"
                    onClick={() => {
                      setGearItem(g);
                      // Typing was a search, so use the gear's own name; it stays editable before Add
                      setName(g.name);
                      inputRef.current?.focus();
                    }}
                  >
                    <span className="pk-add-gear-text">
                      <strong>{g.name}</strong>
                      {g.weight !== undefined && g.weight !== '' && <span>{formatWeight(toOz(g.weight, g.weightUnit))}</span>}
                    </span>
                    <span className="pk-add-gear-link">Link</span>
                  </button>
                ))}
              </div>
            ) : (
              <p className="pk-add-hint">
                {query ? 'No matching gear. It will be added without a link.' : 'Start typing to find a match in your gear closet.'}
              </p>
            )}
          </div>
        )}
      </form>
    </div>
  );
}

interface ItemSheetProps {
  item: Item;
  person?: Person;
  people: Person[];
  gearCloset: GearClosetItem[];
  onClose: () => void;
  onStatus: (statusId: StatusId) => void;
  onQuantity: (quantity: number) => void;
  onCarrier: (carrierId: string | undefined) => void;
  trip: Trip;
  onPackedIn: (personId: string | null, pick: PackedIn | null) => void;
  onOpenItem: (itemId: string) => void;
  onLinkGear: () => void;
  onUnlinkGear: () => void;
  onWeightType: (target: 'worn' | 'food') => void;
  onGroupGear: (isGroupGear: boolean) => void;
  onAssignment: (field: 'broughtByPersonId' | 'carriedByPersonId', personId: string | undefined) => void;
  onForPerson: (personId: string, isSelected: boolean) => void;
  onDelete: () => void;
}

function ItemSheet({
  item,
  person,
  people,
  gearCloset,
  onClose,
  onStatus,
  onQuantity,
  onCarrier,
  trip,
  onPackedIn,
  onOpenItem,
  onLinkGear,
  onUnlinkGear,
  onWeightType,
  onGroupGear,
  onAssignment,
  onForPerson,
  onDelete,
}: ItemSheetProps) {
  const sheetRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // Focus the sheet once when it opens, not on every re-render
  useEffect(() => {
    sheetRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  const status = person ? getStatus(item, person.id) : 'not-packed';
  const qty = person ? getQuantity(item, person.id) : 1;
  const linkedGear = person ? item.personGearItems?.[person.id] : undefined;
  const weightOz = getWeightOz(item, person?.id, gearCloset);
  const weightType = linkedGear?.weightType || 'base';
  const isBringing = status !== 'not-bringing';

  return (
    <div className="pk-sheet-scrim" onClick={onClose}>
      <div
        className="pk-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="pk-sheet-title"
        tabIndex={-1}
        ref={sheetRef}
        onClick={e => e.stopPropagation()}
      >
        <div className="pk-sheet-head">
          <div>
            <h3 id="pk-sheet-title">{item.name}</h3>
            <p className="pk-summary">
              {[person && people.length > 1 ? person.name : null, weightOz !== null ? formatWeight(weightOz) : null].filter(Boolean).join(' · ')}
            </p>
          </div>
          <button type="button" className="pk-sheet-done" onClick={onClose}>Done</button>
        </div>

        {item.description && <p className="pk-sheet-desc">{renderTextWithLinks(item.description)}</p>}

        {person && (
          <div className="pk-field">
            <span className="pk-label">Status</span>
            <div className="pk-chips">
              {DEFAULT_STATUSES.map(s => (
                <button
                  key={s.id}
                  type="button"
                  className={`pk-chip ${status === s.id ? `active pk-status-${s.id}` : ''}`}
                  aria-pressed={status === s.id}
                  onClick={() => onStatus(s.id)}
                >
                  {s.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {person && isBringing && (
          <div className="pk-field">
            <span className="pk-label">Quantity</span>
            <div className="pk-stepper">
              <button type="button" onClick={() => onQuantity(qty - 1)} disabled={qty <= 1} aria-label="Decrease quantity">−</button>
              <span>{qty}</span>
              <button type="button" onClick={() => onQuantity(qty + 1)} aria-label="Increase quantity">+</button>
            </div>
          </div>
        )}

        {person && isBringing && people.length > 1 && (
          <div className="pk-field">
            <span className="pk-label">Carried by</span>
            <div className="pk-chips">
              <button
                type="button"
                className={`pk-chip ${!item.personCarriedBy?.[person.id] ? 'active pk-chip-accent' : ''}`}
                aria-pressed={!item.personCarriedBy?.[person.id]}
                onClick={() => onCarrier(undefined)}
              >
                {person.name}
              </button>
              {people.filter(p => p.id !== person.id).map(p => (
                <button
                  key={p.id}
                  type="button"
                  className={`pk-chip ${item.personCarriedBy?.[person.id] === p.id ? 'active pk-chip-accent' : ''}`}
                  aria-pressed={item.personCarriedBy?.[person.id] === p.id}
                  onClick={() => onCarrier(p.id)}
                >
                  {p.name}
                </button>
              ))}
            </div>
          </div>
        )}

        {person && isBringing && (
          <PackedInField item={item} person={person} people={people} trip={trip} onChange={onPackedIn} />
        )}

        {person && (
          <InsideList item={item} person={person} people={people} trip={trip} isBringing={isBringing} onOpenItem={onOpenItem} />
        )}

        {person && (
          <div className="pk-field">
            <span className="pk-label">{people.length > 1 ? `${person.name}'s gear from the closet` : 'From your gear closet'}</span>
            {linkedGear ? (
              <div className="pk-linked">
                <div>
                  <strong>🏷 {linkedGear.name}</strong>
                  <p className="pk-summary">
                    {[
                      linkedGear.weight !== undefined && linkedGear.weight !== '' ? formatWeight(toOz(linkedGear.weight, linkedGear.weightUnit)) : null,
                      linkedGear.description || null,
                    ].filter(Boolean).join(' · ')}
                  </p>
                </div>
                <div className="pk-segmented" role="group" aria-label="Count weight as">
                  {(['base', 'worn', 'food'] as const).map(type => (
                    <button
                      key={type}
                      type="button"
                      className={weightType === type ? 'active' : ''}
                      aria-pressed={weightType === type}
                      onClick={() => {
                        if (type === weightType) return;
                        // The handler toggles a type on, or back to base when it is already set
                        onWeightType(type === 'base' ? (weightType as 'worn' | 'food') : type);
                      }}
                    >
                      {type === 'base' ? 'Base' : type === 'worn' ? 'Worn' : 'Food'}
                    </button>
                  ))}
                </div>
                <div className="pk-linked-actions">
                  <button type="button" onClick={onLinkGear}>Change</button>
                  <button type="button" onClick={onUnlinkGear}>Unlink</button>
                </div>
              </div>
            ) : (
              <button type="button" className="pk-link-gear" onClick={onLinkGear}>
                + Link an item from the gear closet
              </button>
            )}
          </div>
        )}

        <div className="pk-field">
          <label className="pk-switch">
            <input type="checkbox" checked={Boolean(item.isGroupGear)} onChange={e => onGroupGear(e.target.checked)} />
            <span>Shared group gear</span>
          </label>
          {item.isGroupGear && people.length > 0 && (
            <div className="pk-group">
              <label>
                <span className="pk-label">Brought by</span>
                <select value={item.broughtByPersonId || ''} onChange={e => onAssignment('broughtByPersonId', e.target.value || undefined)}>
                  <option value="">No one yet</option>
                  {people.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </label>
              <label>
                <span className="pk-label">Carried by</span>
                <select value={item.carriedByPersonId || ''} onChange={e => onAssignment('carriedByPersonId', e.target.value || undefined)}>
                  <option value="">No one yet</option>
                  {people.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </label>
              <div>
                <span className="pk-label">For</span>
                <div className="pk-chips">
                  {people.map(p => {
                    const selected = item.forPersonIds?.includes(p.id) || false;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        className={`pk-chip ${selected ? 'active pk-chip-accent' : ''}`}
                        aria-pressed={selected}
                        onClick={() => onForPerson(p.id, !selected)}
                      >
                        {p.name}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>

        <button type="button" className="pk-delete" onClick={onDelete}>Delete item</button>
      </div>
    </div>
  );
}

function PackedInIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
      <path d="M2 6h12v8H2zM4.5 6V3h7v3" strokeLinejoin="round" />
    </svg>
  );
}

/** "Cook kit", or "Sam's Cook kit" when the container is someone else's copy. */
function stepName(step: ChainStep, viewerId: string | undefined, people: Person[]) {
  if (step.kind === 'place') return step.name;
  if (people.length > 1 && step.personId !== viewerId) {
    const owner = people.find(p => p.id === step.personId)?.name;
    if (owner) return `${owner}'s ${step.item.name}`;
  }
  return step.item.name;
}

const samePick = (a: PackedIn | null, b: PackedIn | null) =>
  (a?.itemId ?? null) === (b?.itemId ?? null) && (a?.place ?? null) === (b?.place ?? null);

interface PackedInFieldProps {
  item: Item;
  person: Person;
  people: Person[];
  trip: Trip;
  onChange: (personId: string | null, pick: PackedIn | null) => void;
}

/** "Packed in": the chain this copy sits in, and a picker of places and items from every list. */
function PackedInField({ item, person, people, trip, onChange }: PackedInFieldProps) {
  const [picking, setPicking] = useState(false);
  const [query, setQuery] = useState('');
  const [newPlace, setNewPlace] = useState('');
  const canBeJustMine = people.length > 1;
  const [justMine, setJustMine] = useState(() => hasOwnPackedIn(item, person.id));
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (picking) searchRef.current?.focus();
  }, [picking]);

  const chain = chainOf(trip, item, person.id);
  const current = packedInFor(item, person.id);
  const holder = carrierOf(item, person.id);
  const holderName = people.find(p => p.id === holder)?.name;

  const choose = (pick: PackedIn | null) => {
    onChange(canBeJustMine && justMine ? person.id : null, pick);
    setPicking(false);
    setQuery('');
    setNewPlace('');
  };

  const needle = query.trim().toLowerCase();
  const places = placesOf(trip).filter(name => !needle || name.toLowerCase().includes(needle));
  const groups = trip.categories
    .map(category => ({
      category,
      items: category.items.filter(candidate =>
        (!needle || candidate.name.toLowerCase().includes(needle)) && canPackIn(trip, item, person.id, candidate)),
    }))
    .filter(group => group.items.length > 0);
  const typedPlace = cleanPlaceName(newPlace);

  return (
    <div className="pk-field">
      <span className="pk-label">Packed in</span>
      <div className={`pk-packed${chain.length ? ' set' : ''}`}>
        <button type="button" className="pk-packed-main" onClick={() => setPicking(open => !open)} aria-expanded={picking}>
          {chain.length ? (
            <span className="pk-crumb">
              <strong>{stepName(chain[0], person.id, people)}</strong>
              {chain.slice(1).map((step, index) => (
                <span key={index}> › {stepName(step, person.id, people)}</span>
              ))}
            </span>
          ) : (
            <span className="pk-crumb pk-crumb-empty">Not in anything</span>
          )}
        </button>
        {current ? (
          <button type="button" className="pk-packed-action" onClick={() => choose(null)}>Clear</button>
        ) : (
          <button type="button" className="pk-packed-action" onClick={() => setPicking(open => !open)}>
            {picking ? 'Close' : 'Choose'}
          </button>
        )}
      </div>
      {holder !== person.id && holderName && (
        <p className="pk-hint">{holderName} carries this, so it goes in {holderName}'s things.</p>
      )}

      {picking && (
        <div className="pk-picker">
          {canBeJustMine && (
            <label className="pk-switch pk-picker-scope">
              <input type="checkbox" checked={justMine} onChange={e => setJustMine(e.target.checked)} />
              <span>Only for {person.name}</span>
            </label>
          )}
          <input
            ref={searchRef}
            type="search"
            className="pk-picker-search"
            placeholder="Search all lists…"
            aria-label="Search places and items"
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
          <div className="pk-picker-list">
            <div className="pk-picker-group">Places</div>
            {places.map(name => (
              <button
                key={name}
                type="button"
                className={`pk-picker-opt${current?.place && samePick(current, { place: name }) ? ' selected' : ''}`}
                onClick={() => choose({ place: name })}
              >
                <span>{current?.place === name ? '✓ ' : ''}{name}</span>
                <small>place</small>
              </button>
            ))}
            <form
              className="pk-picker-new"
              onSubmit={e => {
                e.preventDefault();
                if (typedPlace) choose({ place: typedPlace });
              }}
            >
              <input
                type="text"
                placeholder="New place, e.g. Sam's car"
                aria-label="New place name"
                value={newPlace}
                maxLength={60}
                onChange={e => setNewPlace(e.target.value)}
              />
              <button type="submit" disabled={!typedPlace}>Add</button>
            </form>

            {groups.map(({ category, items }) => (
              <div key={category.id}>
                <div className="pk-picker-group">{category.name}</div>
                {items.map(candidate => {
                  const selected = current?.itemId === candidate.id;
                  const where = parentOf(trip, candidate, holder);
                  return (
                    <button
                      key={candidate.id}
                      type="button"
                      className={`pk-picker-opt${selected ? ' selected' : ''}`}
                      onClick={() => choose({ itemId: candidate.id })}
                    >
                      <span>{selected ? '✓ ' : ''}{candidate.name}</span>
                      <small>{where ? `in ${stepName(where, holder, people)}` : ''}</small>
                    </button>
                  );
                })}
              </div>
            ))}
            {groups.length === 0 && needle && places.length === 0 && (
              <p className="pk-hint">Nothing matches. Add it as a new place above.</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

interface InsideListProps {
  item: Item;
  person: Person;
  people: Person[];
  trip: Trip;
  isBringing: boolean;
  onOpenItem: (itemId: string) => void;
}

/** Everything packed in this copy, nested, from every list. */
function InsideList({ item, person, people, trip, isBringing, onOpenItem }: InsideListProps) {
  const nodes = nestedContents(trip, { itemId: item.id, personId: person.id });
  if (nodes.length === 0) return null;
  // Only items on this list can open here; the rest are on their own list's tab
  const listId = trip.categories.find(category => category.items.some(entry => entry.id === item.id))?.id;
  const ownerLabel = (copy: ItemCopy) =>
    people.length > 1 && copy.personId !== person.id ? people.find(p => p.id === copy.personId)?.name : undefined;
  return (
    <div className="pk-field">
      <span className="pk-label">Inside ({nodes.length})</span>
      {!isBringing && (
        <p className="pk-hint pk-hint-warn">
          {nodes.length === 1 ? '1 thing is' : `${nodes.length} things are`} still packed in this. Move {nodes.length === 1 ? 'it' : 'them'} somewhere else.
        </p>
      )}
      <ul className="pk-inside">
        {nodes.map(node => {
          const status = getStatus(node.item, node.personId);
          const owner = ownerLabel(node);
          return (
            <li key={`${node.item.id}:${node.personId}`} style={{ paddingLeft: `${node.depth * 1.25}rem` }}>
              <button type="button" disabled={node.category.id !== listId} onClick={() => onOpenItem(node.item.id)}>
                <span className="pk-inside-name">
                  {node.item.name}
                  <small>{[owner, node.category.name].filter(Boolean).join(' · ')}</small>
                </span>
                <span className={`pk-inside-status pk-status-text-${PACKED_STATUSES.includes(status) ? 'done' : 'todo'}`}>
                  {statusLabel(status)}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
