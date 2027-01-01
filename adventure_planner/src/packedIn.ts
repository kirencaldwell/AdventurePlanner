// "Packed in": each packing item can say what it goes in, either another item
// on the trip (from any list) or a named place such as "Sam's car". Only that
// one pick is stored; chains (stove → cook kit → bear canister → backpack →
// car) and the contents of a container are worked out from the picks.
//
// Picks are per item, but each packer has their own copy of an item, so the
// pick resolves per person: Kiren's stove goes in Kiren's cook kit. A copy
// that someone else carries (Carried by, or group gear's carrier) goes in the
// carrier's container instead.
//
// Shared by the app and the /api/mcp connector.

import type { Category, Item, PackedIn, Person } from './types';

interface TripLike {
  people: Person[];
  categories: Category[];
}

export interface ItemRef {
  item: Item;
  category: Category;
}

/** One person's copy of an item. */
export interface ItemCopy extends ItemRef {
  personId: string;
}

export type ChainStep =
  | { kind: 'item'; item: Item; category: Category; personId: string }
  | { kind: 'place'; name: string };

const MAX_DEPTH = 25;

export const cleanPlaceName = (name: string) => name.trim().replace(/\s+/g, ' ').slice(0, 60);

const samePlace = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export function findItemRef(trip: TripLike, itemId: string | undefined): ItemRef | null {
  if (!itemId) return null;
  for (const category of trip.categories) {
    const item = category.items.find(entry => entry.id === itemId);
    if (item) return { item, category };
  }
  return null;
}

/** The raw pick for one person's copy: their own choice, else the item's. */
export function packedInFor(item: Item, personId: string | undefined): PackedIn | null {
  if (personId && item.personPackedIn && personId in item.personPackedIn) {
    return item.personPackedIn[personId] ?? null;
  }
  const pick = item.packedIn;
  if (!pick || (!pick.itemId && !pick.place)) return null;
  return pick;
}

/** True when this person has their own pick that differs from the item's. */
export const hasOwnPackedIn = (item: Item, personId: string | undefined) =>
  Boolean(personId && item.personPackedIn && personId in item.personPackedIn);

/** Whose container a person's copy goes in: whoever carries that copy. */
export function carrierOf(item: Item, personId: string): string {
  return item.personCarriedBy?.[personId]
    || (item.isGroupGear ? item.carriedByPersonId || item.broughtByPersonId : undefined)
    || personId;
}

const isBringing = (item: Item, personId: string) =>
  (item.personStatuses?.[personId] || 'not-packed') !== 'not-bringing'
  && (!item.forPersonIds?.length || item.forPersonIds.includes(personId));

/** The next step up from one person's copy, or null when it isn't packed in anything. */
export function parentOf(trip: TripLike, item: Item, personId: string): ChainStep | null {
  const pick = packedInFor(item, personId);
  if (!pick) return null;
  if (pick.place) return { kind: 'place', name: pick.place };
  const ref = findItemRef(trip, pick.itemId);
  if (!ref || ref.item.id === item.id) return null;
  return { kind: 'item', item: ref.item, category: ref.category, personId: carrierOf(item, personId) };
}

/** Everything a person's copy sits in, innermost first. Stops at a loop. */
export function chainOf(trip: TripLike, item: Item, personId: string): ChainStep[] {
  const steps: ChainStep[] = [];
  const seen = new Set([`${item.id}:${personId}`]);
  let current: { item: Item; personId: string } = { item, personId };
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const next = parentOf(trip, current.item, current.personId);
    if (!next) break;
    if (next.kind === 'place') {
      steps.push(next);
      break;
    }
    const key = `${next.item.id}:${next.personId}`;
    if (seen.has(key)) break;
    seen.add(key);
    steps.push(next);
    current = next;
  }
  return steps;
}

/** Every copy that someone is bringing: one per person per item. */
export function allCopies(trip: TripLike): ItemCopy[] {
  const copies: ItemCopy[] = [];
  for (const category of trip.categories) {
    for (const item of category.items) {
      const bringing = trip.people.filter(person => isBringing(item, person.id));
      // Group gear is one thing: its copy belongs to whoever carries or brings it
      const owner = item.isGroupGear ? item.carriedByPersonId || item.broughtByPersonId : undefined;
      const people = owner && bringing.some(person => person.id === owner)
        ? bringing.filter(person => person.id === owner)
        : bringing;
      for (const person of people) copies.push({ item, category, personId: person.id });
    }
  }
  return copies;
}

/** Copies packed directly in a container (one person's copy of an item, or a place). */
export function directContents(
  trip: TripLike,
  container: { itemId: string; personId: string } | { place: string },
  copies: ItemCopy[] = allCopies(trip),
): ItemCopy[] {
  return copies.filter(copy => {
    const parent = parentOf(trip, copy.item, copy.personId);
    if (!parent) return false;
    if ('place' in container) return parent.kind === 'place' && samePlace(parent.name, container.place);
    return parent.kind === 'item' && parent.item.id === container.itemId && parent.personId === container.personId;
  });
}

export interface ContentsNode extends ItemCopy {
  depth: number;
}

/** Everything inside a container, nested, in list order. */
export function nestedContents(
  trip: TripLike,
  container: { itemId: string; personId: string } | { place: string },
): ContentsNode[] {
  const copies = allCopies(trip);
  const result: ContentsNode[] = [];
  const seen = new Set<string>();
  if ('itemId' in container) seen.add(`${container.itemId}:${container.personId}`);
  const walk = (target: { itemId: string; personId: string } | { place: string }, depth: number) => {
    if (depth > MAX_DEPTH) return;
    for (const copy of directContents(trip, target, copies)) {
      const key = `${copy.item.id}:${copy.personId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ ...copy, depth });
      walk({ itemId: copy.item.id, personId: copy.personId }, depth + 1);
    }
  };
  walk(container, 0);
  return result;
}

/** The trip's places: every place name any item is packed at, A to Z. */
export function placesOf(trip: TripLike): string[] {
  const names = new Map<string, string>();
  const add = (pick: PackedIn | null | undefined) => {
    const name = pick?.place ? cleanPlaceName(pick.place) : '';
    if (name && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  };
  for (const category of trip.categories) {
    for (const item of category.items) {
      add(item.packedIn);
      Object.values(item.personPackedIn || {}).forEach(add);
    }
  }
  return [...names.values()].sort((a, b) => a.localeCompare(b));
}

/**
 * Whether `candidate` can hold one person's copy of `item` without a loop:
 * not the item itself, and not anything already inside it.
 */
export function canPackIn(trip: TripLike, item: Item, personId: string, candidate: Item): boolean {
  if (candidate.id === item.id) return false;
  const holder = carrierOf(item, personId);
  return !chainOf(trip, candidate, holder).some(step => step.kind === 'item' && step.item.id === item.id);
}

/** Item ids and person ids in picks, remapped for a copied trip. */
export function remapPackedIn(
  item: Item,
  mapItemId: (id: string) => string | undefined,
  mapPersonId: (id: string) => string | undefined,
): Pick<Item, 'packedIn' | 'personPackedIn'> {
  const remap = (pick: PackedIn | null | undefined): PackedIn | null => {
    if (!pick) return null;
    if (pick.place) return { place: pick.place };
    const itemId = pick.itemId ? mapItemId(pick.itemId) : undefined;
    return itemId ? { itemId } : null;
  };
  const personPackedIn = item.personPackedIn
    ? Object.fromEntries(
        Object.entries(item.personPackedIn)
          .map(([personId, pick]) => [mapPersonId(personId), remap(pick)] as const)
          .filter(([personId]) => Boolean(personId)),
      )
    : undefined;
  return {
    packedIn: remap(item.packedIn) ?? undefined,
    personPackedIn: personPackedIn && Object.keys(personPackedIn).length ? personPackedIn : undefined,
  };
}
