// Who does each checklist item on a trip. Shared by the app and the /api/mcp
// connector, so it must only import types.
//
// A reusable checklist names its doers by name or role ("Kiren", "Adult 1",
// "Everyone"). On a trip those match the trip's people: a name matches a
// person with that name, "Everyone" means all of them, and a role is set per
// trip (roles: role -> person id). A trip can also override an item's people
// outright (assignments: item id -> person ids).
//
// "each" items with several people get a check mark per person, stored as
// "<item id>:<person id>"; anything else has one check mark for the item.

import type { ChecklistItem, Person } from './types';

export const EVERYONE = 'everyone';

export const roleKey = (name: string) => name.trim().toLowerCase();

export interface ItemPeople {
  /** Person ids who do the item on this trip, in trip order. */
  personIds: string[];
  /** Names or roles on the checklist that don't match anyone on this trip yet. */
  unmatched: string[];
  /** True when the trip overrides the checklist's assignees. */
  overridden: boolean;
  /** One check mark per person (true) or one for the group (false). */
  perPerson: boolean;
}

export function resolveItemPeople(
  item: ChecklistItem,
  people: Person[],
  roles: Record<string, string> | undefined,
  assignments: Record<string, string[]> | undefined,
): ItemPeople {
  const known = new Set(people.map(person => person.id));
  const override = assignments?.[item.id];
  const ids = new Set<string>();
  const unmatched: string[] = [];
  if (override) {
    override.forEach(id => { if (known.has(id)) ids.add(id); });
  } else {
    for (const name of item.assignees ?? []) {
      const key = roleKey(name);
      if (!key) continue;
      if (key === EVERYONE) {
        people.forEach(person => ids.add(person.id));
        continue;
      }
      const byName = people.find(person => roleKey(person.name) === key);
      const byRole = roles?.[key];
      if (byName) ids.add(byName.id);
      else if (byRole && known.has(byRole)) ids.add(byRole);
      else unmatched.push(name.trim());
    }
  }
  const personIds = people.filter(person => ids.has(person.id)).map(person => person.id);
  return {
    personIds,
    unmatched,
    overridden: Boolean(override),
    perPerson: personIds.length > 1 && item.mode !== 'any',
  };
}

export const personCheckId = (itemId: string, personId: string) => `${itemId}:${personId}`;

/** The check-mark ids an item needs on a trip. */
export const itemCheckIds = (item: ChecklistItem, resolved: ItemPeople) =>
  resolved.perPerson ? resolved.personIds.map(personId => personCheckId(item.id, personId)) : [item.id];

/** Is this person's part of the item done (or the whole item, with no person)? */
export function isItemDone(item: ChecklistItem, resolved: ItemPeople, checked: Set<string>, personId?: string) {
  if (!resolved.perPerson) return checked.has(item.id);
  if (personId) return checked.has(personCheckId(item.id, personId));
  return resolved.personIds.every(id => checked.has(personCheckId(item.id, id)));
}

/** Roles used by a checklist's items that aren't the name of anyone on the trip. */
export function rolesInUse(items: ChecklistItem[], people: Person[]) {
  const names = new Set(people.map(person => roleKey(person.name)));
  const seen = new Map<string, string>();
  for (const item of items) {
    for (const name of item.assignees ?? []) {
      const key = roleKey(name);
      if (key && key !== EVERYONE && !names.has(key) && !seen.has(key)) seen.set(key, name.trim());
    }
  }
  return [...seen.values()];
}

/** Each item's phase: the text of the heading above it, if any. */
export function itemPhases(items: ChecklistItem[]) {
  const phases = new Map<string, string>();
  let current = '';
  for (const item of items) {
    if (item.heading) current = item.text.trim();
    else if (current) phases.set(item.id, current);
  }
  return phases;
}

/** Cleans one item read from storage. Keeps only known fields. */
export function normalizeChecklistItem(raw: Record<string, unknown>): ChecklistItem {
  const assignees = Array.isArray(raw.assignees)
    ? [...new Set(raw.assignees.filter((name): name is string => typeof name === 'string').map(name => name.trim()).filter(Boolean))].slice(0, 50)
    : [];
  return {
    id: String(raw.id),
    text: typeof raw.text === 'string' ? raw.text : '',
    ...(raw.heading === true ? { heading: true } : {}),
    ...(raw.checked === true && raw.heading !== true ? { checked: true } : {}),
    ...(assignees.length && raw.heading !== true ? { assignees } : {}),
    ...(raw.mode === 'any' && raw.heading !== true ? { mode: 'any' as const } : {}),
  };
}

/** Reads a trip's assignments (item id -> person ids). */
export const toAssignments = (value: unknown): Record<string, string[]> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value as Record<string, unknown>)
        .filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]))
        .map(([id, list]) => [id, list.filter((p): p is string => typeof p === 'string' && p !== '')]))
    : {};

/** Reads a trip's roles (role key -> person id). */
export const toRoles = (value: unknown): Record<string, string> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value as Record<string, unknown>)
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== ''))
    : {};
