import { useState } from 'react';
import { StatusStrip } from './PackingListTab';
import { personColorStyle } from './personColors';
import type { Category, Item, Person, StatusId, Trip } from './types';
import './PackingListTab.css';

interface NotPackedTabProps {
  notPackedItems: { category: Category; person: Person; item: Item; status: string; }[];
  trip: Trip;
  currentUserId?: string;
  updateStatus: (categoryId: string, itemId: string, personId: string, statusId: StatusId) => void;
  openList: (categoryId: string) => void;
}

const rowKey = (personId: string, categoryId: string, itemId: string) => `${personId}|${categoryId}|${itemId}`;

export function NotPackedTab({
  notPackedItems,
  trip,
  currentUserId,
  updateStatus,
  openList,
}: NotPackedTabProps) {
  // Rows you change stay put (crossed out) until you leave the tab, so a mis-tap is easy to undo
  const [touched, setTouched] = useState<string[]>([]);

  const stillLeft = new Set(notPackedItems.map(r => rowKey(r.person.id, r.category.id, r.item.id)));
  const rows: { category: Category; person: Person; item: Item; status: StatusId; done: boolean }[] = [];
  for (const person of trip.people) {
    for (const category of trip.categories) {
      for (const item of category.items) {
        const key = rowKey(person.id, category.id, item.id);
        if (!stillLeft.has(key) && !touched.includes(key)) continue;
        rows.push({
          category,
          person,
          item,
          status: item.personStatuses[person.id] || 'not-packed',
          done: !stillLeft.has(key),
        });
      }
    }
  }

  const setStatus = (categoryId: string, itemId: string, personId: string, statusId: StatusId) => {
    const key = rowKey(personId, categoryId, itemId);
    setTouched(prev => (prev.includes(key) ? prev : [...prev, key]));
    updateStatus(categoryId, itemId, personId, statusId);
  };

  const multiplePeople = trip.people.length > 1;

  return (
    <div className="not-packed-panel pk-view">
      <div className="not-packed-header">
        <div>
          <h2>Not Packed</h2>
          <p>Items still needing attention for each person. Tap a status to update it right here.</p>
        </div>
      </div>
      {rows.length === 0 ? (
        <div className="weather-placeholder">
          <h2>Everything packed</h2>
          <p>All items are marked as packed or in the car.</p>
        </div>
      ) : (
        trip.people.map(person => {
          const personRows = rows.filter(r => r.person.id === person.id);
          if (personRows.length === 0) return null;
          const left = personRows.filter(r => !r.done).length;
          return (
            <section
              key={person.id}
              className={`pk-card np-person${multiplePeople ? ' pk-tinted' : ''}`}
              style={multiplePeople ? personColorStyle(trip.people, person.id) : undefined}
              aria-label={`${person.name}'s unpacked items`}
            >
              <header className="pk-column-head np-person-head">
                <span className="pk-avatar" aria-hidden="true">{person.name.trim().charAt(0).toUpperCase() || '?'}</span>
                <h3>{person.name || 'Unnamed'}{currentUserId && person.userId === currentUserId ? ' (you)' : ''}</h3>
                <span className="pk-person-count">{left === 0 ? 'All done' : `${left} left`}</span>
              </header>
              <ul className="pk-list">
                {personRows.map(({ category, item, status, done }) => (
                  <li key={`${category.id}-${item.id}`} className={`pk-row ${done ? 'pk-row-done' : ''}`}>
                    <button
                      type="button"
                      className="pk-row-main"
                      onClick={() => openList(category.id)}
                      title={`Open ${category.name}`}
                    >
                      <span className="pk-row-text">
                        <span className="pk-row-name">{item.name}</span>
                        <span className="pk-row-meta"><span>{category.name}</span></span>
                      </span>
                      <span className="pk-chevron" aria-hidden="true">›</span>
                    </button>
                    <StatusStrip
                      itemName={item.name}
                      status={status}
                      onChange={statusId => setStatus(category.id, item.id, person.id, statusId)}
                    />
                  </li>
                ))}
              </ul>
            </section>
          );
        })
      )}
    </div>
  );
}
