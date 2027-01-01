// Tools for the /api/mcp connector: gear closet, trips (itinerary) and
// packing lists. Read tools work with any access key; write tools are only
// listed (and only allowed by the database) for keys made with "Allow edits".
//
// Everything here works on data returned by mcpApi.ts, which only ever sees
// the key owner's gear and the trips they can open in the app.

import { randomUUID } from 'node:crypto';
import type { Category, Item, Person, TripActivity, TripDay } from './src/types.js';
import { DEFAULT_STATUSES, INITIAL_CATEGORIES } from './src/constants.js';
import {
  EVERYONE,
  isItemDone,
  itemCheckIds,
  itemPhases,
  personCheckId,
  resolveItemPeople,
  roleKey,
  rolesInUse,
} from './src/checklistPeople.js';
import { chainOf, cleanPlaceName, findItemRef, packedInFor } from './src/packedIn.js';
import {
  ConfigError,
  ToolError,
  createChecklist,
  createTrip,
  deleteChecklist,
  deleteGearItems,
  fetchGearCloset,
  getTrip,
  getTripChecklists,
  listChecklists,
  listTrips,
  saveGearItems,
  setTripChecklistAssignees,
  setTripChecklistItems,
  setTripChecklistLink,
  setTripChecklistRole,
  updateChecklist,
  updateTrip,
  type ChecklistItemData,
  type GearItem,
  type StoredChecklist,
  type StoredTrip,
} from './mcpApi.js';

export interface ToolResult {
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export const textResult = (data: Record<string, unknown>): ToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  structuredContent: data,
});

export const errorResult = (message: string): ToolResult => ({ content: [{ type: 'text', text: message }], isError: true });

// ---------- weights ----------

const GRAMS_PER_UNIT: Record<string, number> = { g: 1, kg: 1000, oz: 28.349523125, lb: 453.59237 };
const WEIGHT_UNITS = ['g', 'kg', 'oz', 'lb'];

export function toGrams(weight: number | null, unit: string | null): number | null {
  if (weight === null) return null;
  const factor = GRAMS_PER_UNIT[(unit || 'oz').toLowerCase()];
  return factor ? weight * factor : null;
}

const round = (value: number, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits;

function describeWeight(grams: number | null) {
  if (grams === null) return null;
  return { grams: round(grams), ounces: round(grams / GRAMS_PER_UNIT.oz), pounds: round(grams / GRAMS_PER_UNIT.lb, 2) };
}

const parseWeight = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

// ---------- gear (read) ----------

export function presentItem(item: GearItem, includeDescription: boolean) {
  const grams = toGrams(item.weight, item.weight_unit);
  return {
    id: item.id,
    name: item.name,
    category: item.category ?? 'Uncategorized',
    weight: item.weight === null ? null : { value: item.weight, unit: item.weight_unit || 'oz', ...describeWeight(grams) },
    ...(includeDescription ? { description: item.description } : { has_notes: Boolean(item.description) }),
  };
}

export function summarize(items: GearItem[]) {
  const categories = new Map<string, { items: number; grams: number; weighed: number }>();
  let totalGrams = 0;
  let weighed = 0;
  for (const item of items) {
    const key = item.category ?? 'Uncategorized';
    const entry = categories.get(key) ?? { items: 0, grams: 0, weighed: 0 };
    entry.items += 1;
    const grams = toGrams(item.weight, item.weight_unit);
    if (grams !== null) {
      entry.grams += grams;
      entry.weighed += 1;
      totalGrams += grams;
      weighed += 1;
    }
    categories.set(key, entry);
  }
  return {
    total_items: items.length,
    weighed_items: weighed,
    total_weight_of_weighed_items: describeWeight(totalGrams),
    categories: [...categories.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, entry]) => ({
        name,
        items: entry.items,
        weighed_items: entry.weighed,
        total_weight: describeWeight(entry.grams),
      })),
  };
}

export function searchGear(items: GearItem[], args: Record<string, unknown>) {
  const words = typeof args.query === 'string' ? args.query.toLowerCase().split(/\s+/).filter(Boolean) : [];
  const category = typeof args.category === 'string' && args.category.trim() ? args.category.trim().toLowerCase() : null;
  const unit = typeof args.weight_unit === 'string' && GRAMS_PER_UNIT[args.weight_unit] ? args.weight_unit : 'g';
  const minGrams = typeof args.min_weight === 'number' ? args.min_weight * GRAMS_PER_UNIT[unit] : null;
  const maxGrams = typeof args.max_weight === 'number' ? args.max_weight * GRAMS_PER_UNIT[unit] : null;
  const limit = typeof args.limit === 'number' && args.limit >= 1 ? Math.min(Math.floor(args.limit), 500) : 100;
  const includeNotes = args.include_notes === true;

  const matches = items.filter((item) => {
    if (category && (item.category ?? 'uncategorized').toLowerCase() !== category) return false;
    if (words.length > 0) {
      const haystack = `${item.name} ${item.category ?? ''} ${item.description ?? ''}`.toLowerCase();
      if (!words.every((word) => haystack.includes(word))) return false;
    }
    if (minGrams !== null || maxGrams !== null) {
      const grams = toGrams(item.weight, item.weight_unit);
      if (grams === null) return false;
      if (minGrams !== null && grams < minGrams) return false;
      if (maxGrams !== null && grams > maxGrams) return false;
    }
    return true;
  });

  const weightOf = (item: GearItem) => toGrams(item.weight, item.weight_unit);
  switch (args.sort) {
    case 'weight_asc':
    case 'weight_desc': {
      const direction = args.sort === 'weight_asc' ? 1 : -1;
      matches.sort((a, b) => {
        const wa = weightOf(a);
        const wb = weightOf(b);
        if (wa === null && wb === null) return a.name.localeCompare(b.name);
        if (wa === null) return 1;
        if (wb === null) return -1;
        return (wa - wb) * direction;
      });
      break;
    }
    case 'recent':
      matches.sort((a, b) => (b.last_modified ?? 0) - (a.last_modified ?? 0));
      break;
    default:
      matches.sort((a, b) => a.name.localeCompare(b.name));
  }

  return {
    total_matches: matches.length,
    returned: Math.min(matches.length, limit),
    items: matches.slice(0, limit).map((item) => presentItem(item, includeNotes)),
  };
}

// ---------- argument helpers ----------

type Args = Record<string, unknown>;

function optionalText(args: Args, key: string, max: number): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new ToolError(`"${key}" must be text.`);
  if (value.length > max) throw new ToolError(`"${key}" is too long (max ${max} characters).`);
  return value;
}

function requiredText(args: Args, key: string, max: number): string {
  const value = optionalText(args, key, max)?.trim();
  if (!value) throw new ToolError(`"${key}" is required.`);
  return value;
}

function objectList(args: Args, key: string, max: number): Args[] {
  const value = args[key];
  if (!Array.isArray(value) || value.length === 0) throw new ToolError(`"${key}" must be a non-empty list.`);
  if (value.length > max) throw new ToolError(`"${key}" can have at most ${max} entries.`);
  return value.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new ToolError(`"${key}[${index}]" must be an object.`);
    return entry as Args;
  });
}

function textList(args: Args, key: string, max: number, maxLength = 200): string[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) throw new ToolError(`"${key}" must be a list of text.`);
  if (value.length > max) throw new ToolError(`"${key}" can have at most ${max} entries.`);
  const list = (value as string[]).map((entry) => entry.trim()).filter(Boolean);
  if (list.some((entry) => entry.length > maxLength)) throw new ToolError(`An entry in "${key}" is too long.`);
  return list;
}

function optionalNumber(args: Args, key: string, min: number, max: number): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new ToolError(`"${key}" must be a number from ${min} to ${max}.`);
  }
  return value;
}

function optionalBoolean(args: Args, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new ToolError(`"${key}" must be true or false.`);
  return value;
}

function optionalUnit(args: Args, key = 'weight_unit'): string | undefined {
  const value = optionalText(args, key, 5);
  if (value === undefined) return undefined;
  if (!WEIGHT_UNITS.includes(value)) throw new ToolError(`"${key}" must be one of g, kg, oz, lb.`);
  return value;
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function optionalDate(args: Args, key: string): string | undefined {
  const value = optionalText(args, key, 10);
  if (value === undefined || value === '') return value;
  if (!DATE_PATTERN.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new ToolError(`"${key}" must be a date like 2027-03-14, or "" to clear it.`);
  }
  return value;
}

function optionalCaltopo(args: Args): string | undefined {
  const value = optionalText(args, 'caltopo_url', 500)?.trim();
  if (value === undefined || value === '') return value;
  if (!/^https:\/\/(www\.)?caltopo\.com\//i.test(value)) throw new ToolError('"caltopo_url" must be a https://caltopo.com/ link.');
  return value;
}

// ---------- statuses and people ----------

const STATUS_ALIASES: Record<string, string> = {
  packed: 'fully-packed',
  'fully packed': 'fully-packed',
  done: 'fully-packed',
  unpacked: 'not-packed',
  'not packed': 'not-packed',
  'set aside': 'set-aside',
  'in car': 'in-car',
  'not bringing': 'not-bringing',
  skip: 'not-bringing',
  'needs charging': 'needs-charging',
  'need to buy': 'need-to-buy',
  buy: 'need-to-buy',
};
const STATUS_IDS = DEFAULT_STATUSES.map((status) => status.id);
const statusLabel = (id: string) => DEFAULT_STATUSES.find((status) => status.id === id)?.label ?? id;

function parseStatus(value: unknown): string {
  if (typeof value !== 'string') throw new ToolError(`"status" must be one of: ${STATUS_IDS.join(', ')}.`);
  const key = value.trim().toLowerCase();
  const id = STATUS_IDS.includes(key) ? key : STATUS_ALIASES[key];
  if (!id) throw new ToolError(`Unknown status "${value}". Use one of: ${STATUS_IDS.join(', ')}.`);
  return id;
}

function findPerson(trip: StoredTrip, ref: unknown): Person {
  if (typeof ref !== 'string' || !ref.trim()) throw new ToolError('A person must be given by id or name.');
  const needle = ref.trim().toLowerCase();
  const match = trip.people.find((person) => person.id === ref)
    ?? trip.people.find((person) => person.name.trim().toLowerCase() === needle);
  if (!match) {
    const names = trip.people.map((person) => person.name).join(', ') || 'nobody yet';
    throw new ToolError(`No person "${ref}" on this trip. People: ${names}.`);
  }
  return match;
}

function findItem(trip: StoredTrip, itemId: unknown): { category: Category; item: Item } {
  for (const category of trip.categories) {
    const item = category.items.find((entry) => entry.id === itemId);
    if (item) return { category, item };
  }
  throw new ToolError(`No packing item with id "${String(itemId)}" on this trip. Use get_packing_list to see item ids.`);
}

function findOrAddCategory(trip: StoredTrip, name: string): Category {
  const needle = name.trim().toLowerCase();
  const existing = trip.categories.find((category) => category.id === name || category.name.trim().toLowerCase() === needle);
  if (existing) return existing;
  if (trip.categories.length >= 50) throw new ToolError('This trip already has 50 packing categories.');
  const category: Category = { id: randomUUID(), name: name.trim(), items: [], isPermanent: false };
  trip.categories.push(category);
  return category;
}

const personName = (trip: StoredTrip, id: string | undefined) =>
  id ? trip.people.find((person) => person.id === id)?.name ?? null : null;

// ---------- trip presentation ----------

const todayString = () => new Date().toISOString().slice(0, 10);

function addDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function endDate(trip: StoredTrip): string | null {
  if (!DATE_PATTERN.test(trip.startDate)) return null;
  return addDays(trip.startDate, Math.max((trip.days ?? []).length, 1) - 1);
}

/** Same buckets as the dashboard: Coming up, Ideas, Past, plus templates. */
function tripStatus(trip: StoredTrip): 'template' | 'past' | 'upcoming' | 'idea' {
  if (trip.isTemplate) return 'template';
  const end = endDate(trip);
  if (end && end >= todayString()) return 'upcoming';
  return trip.completed ? 'past' : 'idea';
}

function packingCounts(trip: StoredTrip) {
  return trip.people.map((person) => {
    let total = 0;
    let packed = 0;
    for (const category of trip.categories) {
      for (const item of category.items) {
        const status = item.personStatuses?.[person.id] || 'not-packed';
        if (status === 'not-bringing') continue;
        total += 1;
        if (status === 'fully-packed' || status === 'in-car') packed += 1;
      }
    }
    return { person: person.name, packed, total };
  });
}

function presentTripSummary(trip: StoredTrip) {
  const days = trip.days ?? [];
  return {
    id: trip.id,
    name: trip.name,
    status: tripStatus(trip),
    start_date: trip.startDate || null,
    end_date: endDate(trip),
    day_count: days.length,
    first_location: days.find((day) => day.location)?.location ?? null,
    people: trip.people.map((person) => person.name),
    tags: trip.tags ?? [],
    owned_by_you: trip.isOwner,
  };
}

function presentDay(trip: StoredTrip, day: TripDay, index: number) {
  return {
    id: day.id,
    day_number: index + 1,
    date: DATE_PATTERN.test(trip.startDate) ? addDays(trip.startDate, index) : null,
    location: day.location || '',
    description: day.description || '',
    notes: day.notes || '',
    weather_links: day.weatherLinks || '',
    activities: (day.activities ?? []).map((activity) => ({
      id: activity.id,
      type: activity.type,
      description: activity.description,
      importance: activity.importance,
      miles: activity.miles,
      elevation_gain_ft: activity.elevationGain,
      elevation_loss_ft: activity.elevationLost,
    })),
  };
}

function presentTrip(trip: StoredTrip) {
  return {
    ...presentTripSummary(trip),
    completed: trip.completed,
    caltopo_url: trip.caltopoUrl || null,
    people: trip.people.map((person) => ({ id: person.id, name: person.name, has_account: Boolean(person.userId) })),
    itinerary: (trip.days ?? []).map((day, index) => presentDay(trip, day, index)),
    packing: {
      categories: trip.categories.map((category) => ({ id: category.id, name: category.name, items: category.items.length })),
      progress: packingCounts(trip),
    },
  };
}

function presentPackingItem(trip: StoredTrip, item: Item, person: Person | null, includeNotes: boolean) {
  const personal = person ? item.personGearItems?.[person.id] : undefined;
  const weight = parseWeight(personal?.weight ?? item.weight);
  const unit = (personal?.weightUnit ?? item.weightUnit) || 'oz';
  const statuses = person
    ? { status: item.personStatuses?.[person.id] || 'not-packed' }
    : {
        statuses: Object.fromEntries(trip.people.map((entry) => [entry.name, item.personStatuses?.[entry.id] || 'not-packed'])),
      };
  return {
    id: item.id,
    name: personal?.name || item.name,
    quantity: (person ? item.personQuantities?.[person.id] : undefined) ?? item.quantity ?? 1,
    weight: weight === null ? null : { value: weight, unit, ...describeWeight(toGrams(weight, unit)) },
    gear_item_id: personal?.gearClosetItemId ?? item.gearClosetItemId ?? null,
    ...(item.isGroupGear
      ? {
          group_gear: true,
          brought_by: personName(trip, item.broughtByPersonId),
          carried_by: personName(trip, item.carriedByPersonId),
        }
      : {}),
    ...(item.forPersonIds?.length ? { only_for: item.forPersonIds.map((id) => personName(trip, id)).filter(Boolean) } : {}),
    ...presentPackedIn(trip, item, person),
    ...statuses,
    ...(includeNotes && (personal?.description || item.description) ? { notes: personal?.description || item.description } : {}),
  };
}

function presentPackingList(trip: StoredTrip, args: Args) {
  const person = args.person !== undefined ? findPerson(trip, args.person) : null;
  const statusFilter = args.status !== undefined ? parseStatus(args.status) : null;
  const categoryFilter = typeof args.category === 'string' && args.category.trim() ? args.category.trim().toLowerCase() : null;
  const includeNotes = args.include_notes === true;

  const categories = trip.categories
    .filter((category) => !categoryFilter || category.name.toLowerCase() === categoryFilter || category.id === args.category)
    .map((category) => ({
      id: category.id,
      name: category.name,
      items: category.items
        .filter((item) => {
          if (person && item.forPersonIds?.length && !item.forPersonIds.includes(person.id)) return false;
          if (!statusFilter) return true;
          const ids = person ? [person.id] : trip.people.map((entry) => entry.id);
          return ids.some((id) => (item.personStatuses?.[id] || 'not-packed') === statusFilter);
        })
        .map((item) => presentPackingItem(trip, item, person, includeNotes)),
    }));

  return {
    trip: { id: trip.id, name: trip.name },
    people: trip.people.map((entry) => ({ id: entry.id, name: entry.name })),
    ...(person ? { showing_person: person.name } : {}),
    statuses: DEFAULT_STATUSES.map((status) => ({ id: status.id, label: status.label })),
    progress: packingCounts(trip),
    categories,
  };
}

function presentItemsById(trip: StoredTrip, ids: string[]) {
  return ids.map((id) => {
    const { category, item } = findItem(trip, id);
    return { category: category.name, ...presentPackingItem(trip, item, null, false) };
  });
}

// ---------- building trip parts ----------

function buildActivity(input: Args, index: number): TripActivity {
  const text = (key: string, max = 100) => {
    const value = input[key];
    if (value === undefined || value === null) return '';
    if (typeof value === 'number') return String(value);
    if (typeof value !== 'string' || value.length > max) throw new ToolError(`activities[${index}].${key} must be short text or a number.`);
    return value;
  };
  const importance = input.importance === undefined ? 'mandatory' : input.importance;
  if (importance !== 'mandatory' && importance !== 'optional') {
    throw new ToolError(`activities[${index}].importance must be "mandatory" or "optional".`);
  }
  return {
    id: typeof input.id === 'string' && input.id ? input.id : randomUUID(),
    type: text('type', 50) || 'hiking',
    description: text('description', 2000),
    importance,
    miles: text('miles'),
    elevationGain: text('elevation_gain_ft'),
    elevationLost: text('elevation_loss_ft'),
  };
}

function activityList(input: Args): TripActivity[] | undefined {
  if (input.activities === undefined) return undefined;
  if (!Array.isArray(input.activities) || input.activities.length > 30) throw new ToolError('"activities" must be a list of at most 30.');
  return input.activities.map((entry, index) => {
    if (!entry || typeof entry !== 'object') throw new ToolError(`activities[${index}] must be an object.`);
    return buildActivity(entry as Args, index);
  });
}

function buildDay(input: Args): TripDay {
  return {
    id: randomUUID(),
    location: optionalText(input, 'location', 300)?.trim() ?? '',
    description: optionalText(input, 'description', 5000) ?? '',
    notes: optionalText(input, 'notes', 20000) ?? '',
    weatherLinks: optionalText(input, 'weather_links', 5000) ?? '',
    activities: activityList(input) ?? [],
  };
}

function findDay(trip: StoredTrip, ref: unknown): { day: TripDay; index: number } {
  const days = trip.days ?? [];
  const index = typeof ref === 'number'
    ? ref - 1
    : days.findIndex((day) => day.id === ref);
  if (!Number.isInteger(index) || index < 0 || index >= days.length) {
    throw new ToolError(`No day ${JSON.stringify(ref)} on this trip. Days are numbered 1 to ${days.length}, or use a day id.`);
  }
  return { day: days[index], index };
}

function addPeople(trip: StoredTrip, names: string[]) {
  for (const name of names) {
    if (trip.people.some((person) => person.name.trim().toLowerCase() === name.toLowerCase())) continue;
    if (trip.people.length >= 50) throw new ToolError('A trip can have at most 50 people.');
    trip.people.push({ id: randomUUID(), name });
  }
}

const MAX_ITEMS_PER_TRIP = 2000;

function itemCount(trip: StoredTrip) {
  return trip.categories.reduce((sum, category) => sum + category.items.length, 0);
}

function applyItemFields(trip: StoredTrip, item: Item, input: Args, gear: Map<string, GearItem> | null) {
  const name = optionalText(input, 'name', 200)?.trim();
  if (name) item.name = name;
  const description = optionalText(input, 'description', 5000);
  if (description !== undefined) item.description = description || undefined;
  const quantity = optionalNumber(input, 'quantity', 1, 1000);
  if (quantity !== undefined) item.quantity = Math.floor(quantity);
  const weight = optionalNumber(input, 'weight', 0, 1_000_000);
  if (weight !== undefined) item.weight = weight;
  const unit = optionalUnit(input);
  if (unit !== undefined) item.weightUnit = unit;
  if (input.weight === null) item.weight = undefined;

  if (typeof input.gear_item_id === 'string' && input.gear_item_id) {
    const gearItem = gear?.get(input.gear_item_id);
    if (!gearItem) throw new ToolError(`No gear item with id "${input.gear_item_id}" in your gear closet.`);
    item.gearClosetItemId = gearItem.id;
    if (!name && !item.name) item.name = gearItem.name;
    if (weight === undefined && gearItem.weight !== null) {
      item.weight = gearItem.weight;
      item.weightUnit = gearItem.weight_unit || 'oz';
    }
    if (description === undefined && gearItem.description && !item.description) item.description = gearItem.description;
  } else if (input.gear_item_id === null || input.gear_item_id === '') {
    item.gearClosetItemId = undefined;
  }

  const groupGear = optionalBoolean(input, 'group_gear');
  if (groupGear !== undefined) item.isGroupGear = groupGear;
  if (input.brought_by !== undefined) {
    item.broughtByPersonId = input.brought_by === null || input.brought_by === '' ? undefined : findPerson(trip, input.brought_by).id;
  }
  if (input.carried_by !== undefined) {
    item.carriedByPersonId = input.carried_by === null || input.carried_by === '' ? undefined : findPerson(trip, input.carried_by).id;
  }
  const onlyFor = textList(input, 'only_for', 50);
  if (onlyFor !== undefined) item.forPersonIds = onlyFor.length ? onlyFor.map((ref) => findPerson(trip, ref).id) : undefined;

  if (input.packed_in === null || input.packed_in === '') {
    item.packedIn = undefined;
    item.personPackedIn = undefined;
  } else if (typeof input.packed_in === 'string') {
    const target = input.packed_in.trim();
    const container = findItemRef(trip, target);
    if (container) {
      if (container.item.id === item.id) throw new ToolError(`"${item.name || 'An item'}" can't be packed in itself.`);
      const loops = trip.people.some((person) =>
        chainOf(trip, container.item, person.id).some((step) => step.kind === 'item' && step.item.id === item.id));
      if (loops) throw new ToolError(`"${container.item.name}" is already inside "${item.name}", so it can't hold it.`);
      item.packedIn = { itemId: container.item.id };
    } else {
      const place = cleanPlaceName(target);
      if (!place) throw new ToolError('"packed_in" needs an item id or a place name.');
      item.packedIn = { place };
    }
    item.personPackedIn = undefined;
  }
}

function describePackedIn(trip: StoredTrip, item: Item, personId: string | undefined) {
  const pick = packedInFor(item, personId);
  if (!pick) return null;
  if (pick.place) return { place: pick.place };
  const ref = findItemRef(trip, pick.itemId);
  return ref ? { item_id: ref.item.id, item_name: ref.item.name } : null;
}

function presentPackedIn(trip: StoredTrip, item: Item, person: Person | null) {
  if (person) {
    const chain = chainOf(trip, item, person.id).map((step) => (step.kind === 'place' ? step.name : step.item.name));
    const packedIn = describePackedIn(trip, item, person.id);
    return packedIn ? { packed_in: packedIn, packed_in_chain: chain } : {};
  }
  const packedIn = describePackedIn(trip, item, undefined);
  const overrides = Object.keys(item.personPackedIn ?? {})
    .map((personId) => [personName(trip, personId), describePackedIn(trip, item, personId)] as const)
    .filter(([name]) => Boolean(name));
  return {
    ...(packedIn ? { packed_in: packedIn } : {}),
    ...(overrides.length ? { packed_in_by_person: Object.fromEntries(overrides) } : {}),
  };
}

async function gearMap(accessKey: string, inputs: Args[]): Promise<Map<string, GearItem> | null> {
  if (!inputs.some((input) => typeof input.gear_item_id === 'string' && input.gear_item_id)) return null;
  return new Map((await fetchGearCloset(accessKey)).map((item) => [item.id, item]));
}

function copyPackingList(source: StoredTrip): Category[] {
  return source.categories.map((category) => ({
    id: randomUUID(),
    name: category.name,
    isPermanent: false,
    items: category.items.map((item) => ({
      id: randomUUID(),
      name: item.name,
      description: item.description,
      weight: item.weight,
      weightUnit: item.weightUnit,
      gearClosetItemId: item.gearClosetItemId,
      isGroupGear: item.isGroupGear,
      quantity: item.quantity,
      personStatuses: {},
    })),
  }));
}

// ---------- tool definitions ----------

// ---------- checklists ----------

const MAX_CHECKLIST_ITEMS = 500;

const stepsOf = (checklist: StoredChecklist) => checklist.items.filter((item) => !item.heading);

function presentChecklistSummary(checklist: StoredChecklist, trip: StoredTrip | null) {
  const checked = new Set(checklist.checkedItemIds);
  const steps = stepsOf(checklist);
  return {
    id: checklist.id,
    name: checklist.name,
    ...(checklist.description ? { description: checklist.description } : {}),
    items: steps.length,
    ...(trip
      ? {
          done: steps.filter((item) => isItemDone(item, resolveItemPeople(item, trip.people, checklist.roles, checklist.assignments), checked)).length,
          is_yours: checklist.isOwner,
        }
      : { linked_trips: checklist.trips.map((entry) => ({ id: entry.id, name: entry.name, ...(entry.isTemplate ? { template: true } : {}) })) }),
  };
}

/** One item as stored on the reusable checklist. */
function presentItemDefinition(item: ChecklistItemData, phase: string | undefined) {
  if (item.heading) return { id: item.id, phase_heading: item.text };
  return {
    id: item.id,
    text: item.text,
    ...(phase ? { phase } : {}),
    ...(item.assignees?.length ? { assignees: item.assignees } : {}),
    ...(item.assignees && (item.assignees.length > 1 || item.assignees.some((name) => roleKey(name) === EVERYONE))
      ? { mode: item.mode === 'any' ? 'any' : 'each' }
      : {}),
    ...(item.checked ? { checked: true } : {}),
  };
}

function presentChecklist(checklist: StoredChecklist) {
  const phases = itemPhases(checklist.items);
  return {
    ...presentChecklistSummary(checklist, null),
    item_list: checklist.items.map((item) => presentItemDefinition(item, phases.get(item.id))),
  };
}

/** A checklist as it stands on one trip: who does each step and what's done. */
function presentTripChecklist(checklist: StoredChecklist, trip: StoredTrip, onlyPersonId?: string) {
  const checked = new Set(checklist.checkedItemIds);
  const phases = itemPhases(checklist.items);
  const names = new Map(trip.people.map((person) => [person.id, person.name]));
  const items = checklist.items.flatMap((item): Record<string, unknown>[] => {
    if (item.heading) return onlyPersonId ? [] : [{ id: item.id, phase_heading: item.text }];
    const resolved = resolveItemPeople(item, trip.people, checklist.roles, checklist.assignments);
    if (onlyPersonId && !resolved.personIds.includes(onlyPersonId)) return [];
    const phase = phases.get(item.id);
    return [{
      id: item.id,
      text: item.text,
      ...(phase ? { phase } : {}),
      ...(item.assignees?.length ? { checklist_assignees: item.assignees } : {}),
      done_by: resolved.personIds.map((id) => names.get(id) ?? id),
      ...(resolved.unmatched.length ? { unfilled_roles: resolved.unmatched } : {}),
      ...(resolved.overridden ? { changed_for_this_trip: true } : {}),
      ...(resolved.personIds.length > 1 ? { mode: resolved.perPerson ? 'each' : 'any' } : {}),
      ...(resolved.perPerson
        ? { checked_by: Object.fromEntries(resolved.personIds.map((id) => [names.get(id) ?? id, checked.has(personCheckId(item.id, id))])) }
        : {}),
      checked: isItemDone(item, resolved, checked),
    }];
  });
  const roles = rolesInUse(checklist.items, trip.people);
  return {
    ...presentChecklistSummary(checklist, trip),
    ...(roles.length
      ? { roles: Object.fromEntries(roles.map((role) => [role, names.get(checklist.roles[roleKey(role)]) ?? null])) }
      : {}),
    item_list: items,
  };
}

/** Each person's next unchecked step across a trip's checklists, in order. */
function nextSteps(checklists: StoredChecklist[], trip: StoredTrip) {
  return Object.fromEntries(trip.people.map((person) => {
    for (const checklist of checklists) {
      const checked = new Set(checklist.checkedItemIds);
      const phases = itemPhases(checklist.items);
      for (const item of stepsOf(checklist)) {
        const resolved = resolveItemPeople(item, trip.people, checklist.roles, checklist.assignments);
        if (resolved.personIds.includes(person.id) && !isItemDone(item, resolved, checked, person.id)) {
          return [person.name, { checklist: checklist.name, item_id: item.id, text: item.text, ...(phases.get(item.id) ? { phase: phases.get(item.id) } : {}) }];
        }
      }
    }
    return [person.name, null];
  }));
}

const MODE_VALUES = ['each', 'any'];

function optionalMode(args: Args): 'each' | 'any' | undefined {
  const value = args.mode;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !MODE_VALUES.includes(value)) throw new ToolError('"mode" must be "each" or "any".');
  return value as 'each' | 'any';
}

/**
 * New items from a list of texts or objects ({text, assignees, mode, phase}
 * or {phase_heading}). Returns them with the phase each should go under.
 */
function newChecklistItems(args: Args, key: string): { item: ChecklistItemData; phase?: string }[] {
  const value = args[key];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ToolError(`"${key}" must be a list.`);
  if (value.length > MAX_CHECKLIST_ITEMS) throw new ToolError(`"${key}" can have at most ${MAX_CHECKLIST_ITEMS} entries.`);
  return value.flatMap((entry, index): { item: ChecklistItemData; phase?: string }[] => {
    if (typeof entry === 'string') {
      const text = entry.trim();
      if (text.length > 1000) throw new ToolError(`"${key}[${index}]" is too long.`);
      return text ? [{ item: { id: randomUUID(), text } }] : [];
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new ToolError(`"${key}[${index}]" must be text or an object.`);
    const input = entry as Args;
    const heading = optionalText(input, 'phase_heading', 200)?.trim();
    if (heading) return [{ item: { id: randomUUID(), text: heading, heading: true } }];
    const text = requiredText(input, 'text', 1000);
    const assignees = textList(input, 'assignees', 50, 100);
    const mode = optionalMode(input);
    const phase = optionalText(input, 'phase', 200)?.trim();
    return [{
      item: { id: randomUUID(), text, ...(assignees?.length ? { assignees } : {}), ...(mode === 'any' ? { mode } : {}) },
      ...(phase ? { phase } : {}),
    }];
  });
}

/** Puts items under their phase heading (made at the end if missing), or at `position`. */
function insertChecklistItems(items: ChecklistItemData[], added: { item: ChecklistItemData; phase?: string }[], position: number) {
  const next = [...items];
  let at = position;
  for (const { item, phase } of added) {
    if (!phase) {
      next.splice(at, 0, item);
      at += 1;
      continue;
    }
    let headingIndex = next.findIndex((entry) => entry.heading && entry.text.trim().toLowerCase() === phase.toLowerCase());
    if (headingIndex < 0) {
      next.push({ id: randomUUID(), text: phase, heading: true });
      headingIndex = next.length - 1;
    }
    // End of that phase: just before the next heading.
    let end = headingIndex + 1;
    while (end < next.length && !next[end].heading) end += 1;
    next.splice(end, 0, item);
    if (end < at) at += 1;
  }
  return next;
}

function findChecklistItem(checklist: StoredChecklist, itemId: unknown): ChecklistItemData {
  const item = checklist.items.find((entry) => entry.id === itemId);
  if (!item) throw new ToolError(`No item "${String(itemId)}" in checklist "${checklist.name}". Use get_checklist for item ids.`);
  return item;
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const DELETE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

const tripId = { type: 'string', description: 'Trip id from list_trips.' };
const personRef = { type: 'string', description: 'Person on the trip, by id or name.' };
const weightProps = {
  weight: { type: ['number', 'null'], minimum: 0, description: 'Weight in weight_unit.' },
  weight_unit: { type: 'string', enum: WEIGHT_UNITS, description: 'Defaults to oz.' },
};
const statusProp = { type: 'string', enum: STATUS_IDS, description: 'Packing status. "fully-packed" means packed.' };
const activitySchema = {
  type: 'object',
  properties: {
    type: { type: 'string', description: 'e.g. hiking, biking, ski-touring, climbing, or anything else.' },
    description: { type: 'string' },
    importance: { type: 'string', enum: ['mandatory', 'optional'], description: 'Defaults to mandatory.' },
    miles: { type: ['number', 'string'] },
    elevation_gain_ft: { type: ['number', 'string'] },
    elevation_loss_ft: { type: ['number', 'string'] },
  },
  additionalProperties: false,
};
const dayProps = {
  location: { type: 'string', description: 'Place name or "lat, lon". Used for the weather forecast and the map.' },
  description: { type: 'string', description: 'Short plan for the day.' },
  notes: { type: 'string' },
  weather_links: { type: 'string', description: 'Links to forecasts, one per line.' },
  activities: { type: 'array', items: activitySchema, maxItems: 30 },
};
const packingItemProps = {
  name: { type: 'string' },
  description: { type: 'string', description: 'Notes for the item.' },
  quantity: { type: 'integer', minimum: 1 },
  ...weightProps,
  gear_item_id: { type: ['string', 'null'], description: 'Link to a gear closet item (from search_gear). Fills in name, weight and notes when not given.' },
  group_gear: { type: 'boolean', description: 'Shared gear one person brings for the group.' },
  brought_by: { type: ['string', 'null'], description: 'Group gear: who brings it (person id or name).' },
  carried_by: { type: ['string', 'null'], description: 'Group gear: who carries it (person id or name).' },
  only_for: { type: 'array', items: { type: 'string' }, description: 'Only these people need it (ids or names). Empty list = everyone.' },
  packed_in: {
    type: ['string', 'null'],
    description: 'What this item is packed in, for everyone: the id of another packing item on this trip (any category, e.g. a bear canister or backpack), or a place name such as "Sam\'s car". Each person\'s copy goes in their own copy of that item. null clears it.',
  },
};

interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
  writes: boolean;
}

const tool = (definition: Omit<ToolDefinition, 'annotations'> & { annotations: Record<string, unknown> }): ToolDefinition => ({
  ...definition,
  annotations: { title: definition.title, ...definition.annotations },
});

const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

const CHECKLIST_ITEM_INPUT = {
  anyOf: [
    { type: 'string', description: 'Item text.' },
    object({
      text: { type: 'string' },
      assignees: { type: 'array', items: { type: 'string' }, description: 'Who does it: people\'s names, roles like "Adult 1" (filled in per trip with set_checklist_role), or "Everyone".' },
      mode: { type: 'string', enum: ['each', 'any'], description: 'With several assignees: "each" (default) = every person checks it off; "any" = one check for the group.' },
      phase: { type: 'string', description: 'Phase heading to put it under, e.g. "Before driving". Made at the end if it does not exist.' },
    }, ['text']),
    object({ phase_heading: { type: 'string', description: 'Adds a phase heading here instead of a step.' } }, ['phase_heading']),
  ],
};

export const TOOLS: ToolDefinition[] = [
  // gear
  tool({
    name: 'gear_closet_summary',
    title: 'Gear closet summary',
    description: 'Overview of the gear closet: item count, total weight, and each category with its item count and weight. Start here to see what categories exist.',
    inputSchema: object({}),
    annotations: READ_ONLY,
    writes: false,
  }),
  tool({
    name: 'search_gear',
    title: 'Search gear',
    description: 'List or search gear in the closet. All filters are optional; with none, returns everything. Text search matches name, category and notes. Weights are returned in the stored unit plus grams, ounces and pounds.',
    inputSchema: object({
      query: { type: 'string', description: 'Words to match against name, category and notes (case-insensitive, all words must match).' },
      category: { type: 'string', description: 'Only items in this category (case-insensitive). See gear_closet_summary for the list.' },
      min_weight: { type: 'number', description: 'Only items weighing at least this much (in weight_unit). Items without a weight are excluded when a weight filter is set.' },
      max_weight: { type: 'number', description: 'Only items weighing at most this much (in weight_unit).' },
      weight_unit: { type: 'string', enum: WEIGHT_UNITS, description: 'Unit for min_weight and max_weight. Defaults to g.' },
      sort: { type: 'string', enum: ['name', 'weight_asc', 'weight_desc', 'recent'], description: 'Sort order. Defaults to name.' },
      include_notes: { type: 'boolean', description: 'Include each item\'s notes/description. Defaults to false to keep results short.' },
      limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum items to return. Defaults to 100.' },
    }),
    annotations: READ_ONLY,
    writes: false,
  }),
  tool({
    name: 'get_gear_item',
    title: 'Get gear item',
    description: 'Full details for one or more gear items by id (from search_gear), including notes.',
    inputSchema: object({ ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 50, description: 'Gear item ids.' } }, ['ids']),
    annotations: READ_ONLY,
    writes: false,
  }),
  tool({
    name: 'add_gear_items',
    title: 'Add gear',
    description: 'Add items to the gear closet. Check search_gear first to avoid duplicates.',
    inputSchema: object({
      items: {
        type: 'array',
        minItems: 1,
        maxItems: 100,
        items: object({
          name: { type: 'string' },
          category: { type: 'string', description: 'Gear closet category, e.g. Shelter, Sleep System, Clothing.' },
          ...weightProps,
          description: { type: 'string', description: 'Notes.' },
        }, ['name']),
      },
    }, ['items']),
    annotations: WRITE,
    writes: true,
  }),
  tool({
    name: 'update_gear_items',
    title: 'Edit gear',
    description: 'Change gear closet items by id. Only the fields you pass change; pass null or "" to clear category, weight or description.',
    inputSchema: object({
      items: {
        type: 'array',
        minItems: 1,
        maxItems: 100,
        items: object({
          id: { type: 'string' },
          name: { type: 'string' },
          category: { type: ['string', 'null'] },
          ...weightProps,
          description: { type: ['string', 'null'] },
        }, ['id']),
      },
    }, ['items']),
    annotations: { ...WRITE, idempotentHint: true },
    writes: true,
  }),
  tool({
    name: 'delete_gear_items',
    title: 'Delete gear',
    description: 'Permanently delete gear closet items by id. Packing list items linked to them keep their own name and weight. Confirm with the user first.',
    inputSchema: object({ ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 100 } }, ['ids']),
    annotations: DELETE,
    writes: true,
  }),

  // trips
  tool({
    name: 'list_trips',
    title: 'List trips',
    description: 'List trips you own or that were shared with you. status: upcoming (dated, not over), idea (undated, or ended without being marked done), past (marked completed and last day before today), template.',
    inputSchema: object({
      status: { type: 'string', enum: ['upcoming', 'idea', 'past', 'template', 'all'], description: 'Defaults to all trips except templates.' },
      query: { type: 'string', description: 'Words to match in the name, tags, people or locations.' },
    }),
    annotations: READ_ONLY,
    writes: false,
  }),
  tool({
    name: 'get_trip',
    title: 'Get trip',
    description: 'Full plan for one trip: dates, people, day-by-day itinerary with activities, CalTopo link, tags, and packing progress per person. Use get_packing_list for the items.',
    inputSchema: object({ trip_id: tripId }, ['trip_id']),
    annotations: READ_ONLY,
    writes: false,
  }),
  tool({
    name: 'create_trip',
    title: 'Create trip',
    description: 'Create a new trip owned by you. Optionally copy the packing list from another trip or template (statuses start as not packed).',
    inputSchema: object({
      name: { type: 'string' },
      start_date: { type: 'string', description: 'YYYY-MM-DD. Leave out for an undated idea.' },
      people: { type: 'array', items: { type: 'string' }, description: 'Names of people on the trip.' },
      days: { type: 'array', maxItems: 60, items: object(dayProps), description: 'Itinerary, one entry per day.' },
      tags: { type: 'array', items: { type: 'string' } },
      caltopo_url: { type: 'string' },
      copy_packing_list_from: { type: 'string', description: 'Trip or template id to copy packing categories and items from.' },
    }, ['name']),
    annotations: WRITE,
    writes: true,
  }),
  tool({
    name: 'update_trip',
    title: 'Edit trip details',
    description: 'Change a trip\'s name, start date, tags, CalTopo link, completed flag, or people. Only the fields you pass change.',
    inputSchema: object({
      trip_id: tripId,
      name: { type: 'string' },
      start_date: { type: 'string', description: 'YYYY-MM-DD, or "" to clear.' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Replaces all tags.' },
      caltopo_url: { type: 'string', description: 'https://caltopo.com/ link, or "" to clear.' },
      completed: { type: 'boolean', description: 'Marks the trip as done (moves it to Past).' },
      add_people: { type: 'array', items: { type: 'string' }, description: 'Names to add.' },
      rename_people: { type: 'array', items: object({ person: personRef, name: { type: 'string' } }, ['person', 'name']) },
      remove_people: { type: 'array', items: { type: 'string' }, description: 'People to remove (ids or names). Their packing statuses are removed too.' },
    }, ['trip_id']),
    annotations: { ...WRITE, idempotentHint: true },
    writes: true,
  }),
  tool({
    name: 'add_trip_days',
    title: 'Add itinerary days',
    description: 'Add days to a trip\'s itinerary. Days are dated from the trip start date in order.',
    inputSchema: object({
      trip_id: tripId,
      days: { type: 'array', minItems: 1, maxItems: 60, items: object(dayProps) },
      after_day: { type: 'integer', minimum: 0, description: 'Insert after this day number (0 = at the start). Defaults to the end.' },
    }, ['trip_id', 'days']),
    annotations: WRITE,
    writes: true,
  }),
  tool({
    name: 'update_trip_day',
    title: 'Edit itinerary day',
    description: 'Change one itinerary day. Only the fields you pass change; "activities" replaces the day\'s whole activity list.',
    inputSchema: object({
      trip_id: tripId,
      day: { type: ['integer', 'string'], description: 'Day number (1 = first day) or day id.' },
      ...dayProps,
    }, ['trip_id', 'day']),
    annotations: { ...WRITE, idempotentHint: true },
    writes: true,
  }),
  tool({
    name: 'remove_trip_days',
    title: 'Remove itinerary days',
    description: 'Remove days from a trip\'s itinerary (by day number or id). Later days move up. Confirm with the user first.',
    inputSchema: object({
      trip_id: tripId,
      days: { type: 'array', minItems: 1, items: { type: ['integer', 'string'] } },
    }, ['trip_id', 'days']),
    annotations: DELETE,
    writes: true,
  }),

  // packing
  tool({
    name: 'get_packing_list',
    title: 'Get packing list',
    description: 'A trip\'s packing list by category, with each item\'s status per person (or for one person), quantity, weight, group-gear assignment, and what it is packed in (another item or a place like a car).',
    inputSchema: object({
      trip_id: tripId,
      person: { ...personRef, description: 'Only this person\'s view (their items, statuses and personal gear).' },
      status: { ...statusProp, description: 'Only items with this status (for the person, or for anyone).' },
      category: { type: 'string', description: 'Only this category (name or id).' },
      include_notes: { type: 'boolean' },
    }, ['trip_id']),
    annotations: READ_ONLY,
    writes: false,
  }),
  tool({
    name: 'add_packing_items',
    title: 'Add packing items',
    description: 'Add items to a trip\'s packing list. A category that does not exist yet is created. New items start as not packed.',
    inputSchema: object({
      trip_id: tripId,
      items: {
        type: 'array',
        minItems: 1,
        maxItems: 200,
        items: object({ category: { type: 'string', description: 'Category name, e.g. Basic Gear, Clothes, Food.' }, ...packingItemProps }, ['category']),
      },
    }, ['trip_id', 'items']),
    annotations: WRITE,
    writes: true,
  }),
  tool({
    name: 'update_packing_items',
    title: 'Edit packing items',
    description: 'Change packing items by id (from get_packing_list). Only the fields you pass change. Pass "category" to move an item.',
    inputSchema: object({
      trip_id: tripId,
      items: {
        type: 'array',
        minItems: 1,
        maxItems: 200,
        items: object({ item_id: { type: 'string' }, category: { type: 'string', description: 'Move to this category.' }, ...packingItemProps }, ['item_id']),
      },
    }, ['trip_id', 'items']),
    annotations: { ...WRITE, idempotentHint: true },
    writes: true,
  }),
  tool({
    name: 'set_packing_status',
    title: 'Set packing status',
    description: 'Set the packing status of items for one person or everyone. Choose items by id, by category, or all.',
    inputSchema: object({
      trip_id: tripId,
      status: statusProp,
      person: { type: 'string', description: 'Person id or name, or "everyone". Optional when the trip has one person.' },
      item_ids: { type: 'array', items: { type: 'string' } },
      category: { type: 'string', description: 'Every item in this category (name or id).' },
      all_items: { type: 'boolean', description: 'Every item on the list.' },
    }, ['trip_id', 'status']),
    annotations: { ...WRITE, idempotentHint: true },
    writes: true,
  }),
  tool({
    name: 'remove_packing_items',
    title: 'Remove packing items',
    description: 'Remove items from a trip\'s packing list by id. To keep an item but skip it, set its status to not-bringing instead.',
    inputSchema: object({ trip_id: tripId, item_ids: { type: 'array', minItems: 1, items: { type: 'string' } } }, ['trip_id', 'item_ids']),
    annotations: DELETE,
    writes: true,
  }),

  // checklists
  tool({
    name: 'list_checklists',
    title: 'List checklists',
    description: 'List your reusable checklists (e.g. "Before leaving home", "Trailhead"), with item counts and the trips each is linked to. Trips link to checklists and keep their own check marks; see get_trip_checklists.',
    inputSchema: object({
      query: { type: 'string', description: 'Words to match in the name, description or items.' },
      include_items: { type: 'boolean', description: 'Include every item. Defaults to false.' },
    }),
    annotations: READ_ONLY,
    writes: false,
  }),
  tool({
    name: 'get_checklist',
    title: 'Get checklist',
    description: 'Full items of one or more of your checklists by id (from list_checklists).',
    inputSchema: object({ ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 50 } }, ['ids']),
    annotations: READ_ONLY,
    writes: false,
  }),
  tool({
    name: 'get_trip_checklists',
    title: 'Get trip checklists',
    description: 'The checklists linked to a trip as they stand on that trip: phases, who does each item (names matched to the trip\'s people, roles filled in, per-trip changes), what is checked (per person for "each" items), and each person\'s next step. Pass person to see only their items.',
    inputSchema: object({ trip_id: tripId, person: { ...personRef, description: 'Only this person\'s items (id or name).' } }, ['trip_id']),
    annotations: READ_ONLY,
    writes: false,
  }),
  tool({
    name: 'create_checklist',
    title: 'Create checklist',
    description: 'Create a reusable checklist. Check list_checklists first to avoid duplicates. Optionally link it to trips right away.',
    inputSchema: object({
      name: { type: 'string' },
      description: { type: 'string' },
      items: { type: 'array', items: CHECKLIST_ITEM_INPUT, maxItems: 500, description: 'Items in order: text, or objects with assignees, mode and phase, or phase headings.' },
      link_to_trips: { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'Trip ids to link the new checklist to.' },
    }, ['name']),
    annotations: WRITE,
    writes: true,
  }),
  tool({
    name: 'update_checklist',
    title: 'Edit checklist',
    description: 'Change one of your checklists: rename it, change its description, add, edit, remove or reorder items and phase headings, and set who does each item. Changes show on every trip it is linked to. Check marks on trips are kept for items that stay.',
    inputSchema: object({
      checklist_id: { type: 'string' },
      name: { type: 'string' },
      description: { type: 'string', description: '"" to clear.' },
      add_items: { type: 'array', items: CHECKLIST_ITEM_INPUT, maxItems: 500, description: 'New items: text, or objects with assignees, mode and phase, or phase headings.' },
      add_after_item_id: { type: 'string', description: 'Insert the new items after this item. Defaults to the end.' },
      edit_items: {
        type: 'array',
        items: object({
          item_id: { type: 'string' },
          text: { type: 'string' },
          assignees: { type: 'array', items: { type: 'string' }, description: 'Replaces who does it ([] = nobody). Names, roles or "Everyone".' },
          mode: { type: 'string', enum: ['each', 'any'] },
          phase: { type: 'string', description: 'Move the item to the end of this phase ("" = before the first phase).' },
        }, ['item_id']),
        description: 'Change items (or phase headings\' text). Only the fields you pass change.',
      },
      remove_item_ids: { type: 'array', items: { type: 'string' } },
      item_order: { type: 'array', items: { type: 'string' }, description: 'Item ids in the new order. Items left out keep their order after the listed ones.' },
    }, ['checklist_id']),
    annotations: { ...WRITE, idempotentHint: false },
    writes: true,
  }),
  tool({
    name: 'delete_checklist',
    title: 'Delete checklist',
    description: 'Permanently delete one of your checklists. It is removed from every trip it is linked to, with their check marks. Confirm with the user first.',
    inputSchema: object({ checklist_id: { type: 'string' } }, ['checklist_id']),
    annotations: DELETE,
    writes: true,
  }),
  tool({
    name: 'link_checklist',
    title: 'Link checklist to trip',
    description: 'Link one of your checklists to a trip or template. Items start unchecked on that trip.',
    inputSchema: object({ trip_id: tripId, checklist_id: { type: 'string' } }, ['trip_id', 'checklist_id']),
    annotations: { ...WRITE, idempotentHint: true },
    writes: true,
  }),
  tool({
    name: 'unlink_checklist',
    title: 'Remove checklist from trip',
    description: 'Remove a checklist from a trip (and that trip\'s check marks for it). The checklist itself is kept.',
    inputSchema: object({ trip_id: tripId, checklist_id: { type: 'string' } }, ['trip_id', 'checklist_id']),
    annotations: DELETE,
    writes: true,
  }),
  tool({
    name: 'check_checklist_items',
    title: 'Check off checklist items',
    description: 'Check or uncheck items of a checklist on one trip. Choose items by id or all_items. For "each" items done by several people, pass person to check off only their part; without it, every person\'s part is set.',
    inputSchema: object({
      trip_id: tripId,
      checklist_id: { type: 'string' },
      person: { ...personRef, description: 'Only this person\'s part of "each" items (id or name).' },
      item_ids: { type: 'array', items: { type: 'string' } },
      all_items: { type: 'boolean' },
      checked: { type: 'boolean', description: 'false to uncheck. Defaults to true.' },
    }, ['trip_id', 'checklist_id']),
    annotations: { ...WRITE, idempotentHint: true },
    writes: true,
  }),
  tool({
    name: 'assign_checklist_items',
    title: 'Assign checklist items on a trip',
    description: 'Change who does items of a checklist on one trip only (the reusable checklist is not changed; use update_checklist for that). Pass people, or reset to go back to the checklist\'s own assignees.',
    inputSchema: object({
      trip_id: tripId,
      checklist_id: { type: 'string' },
      item_ids: { type: 'array', items: { type: 'string' } },
      all_items: { type: 'boolean' },
      people: { type: 'array', items: { type: 'string' }, description: 'People on the trip (ids or names). [] = nobody.' },
      reset: { type: 'boolean', description: 'true to use the checklist\'s own assignees again.' },
    }, ['trip_id', 'checklist_id']),
    annotations: { ...WRITE, idempotentHint: true },
    writes: true,
  }),
  tool({
    name: 'set_checklist_role',
    title: 'Fill in a checklist role on a trip',
    description: 'Say who plays a role (like "Adult 1") used by checklist assignees on one trip. Applies to all the trip\'s checklists. Pass person null to clear.',
    inputSchema: object({
      trip_id: tripId,
      role: { type: 'string' },
      person: { type: ['string', 'null'], description: 'Person on the trip (id or name), or null to clear.' },
    }, ['trip_id', 'role']),
    annotations: { ...WRITE, idempotentHint: true },
    writes: true,
  }),
];

export function listTools(canWrite: boolean) {
  return TOOLS.filter((definition) => canWrite || !definition.writes)
    .map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations }));
}

// ---------- handlers ----------

type Handler = (args: Args, accessKey: string) => Promise<Record<string, unknown>>;

function requireTripId(args: Args) {
  return requiredText(args, 'trip_id', 100);
}

const HANDLERS: Record<string, Handler> = {
  async gear_closet_summary(_args, key) {
    return summarize(await fetchGearCloset(key));
  },

  async search_gear(args, key) {
    return searchGear(await fetchGearCloset(key), args);
  },

  async get_gear_item(args, key) {
    const ids = Array.isArray(args.ids) ? args.ids.filter((id): id is string => typeof id === 'string').slice(0, 50) : [];
    if (ids.length === 0) throw new ToolError('Pass at least one gear item id in "ids".');
    const byId = new Map((await fetchGearCloset(key)).map((item) => [item.id, item]));
    return {
      items: ids.filter((id) => byId.has(id)).map((id) => presentItem(byId.get(id)!, true)),
      not_found: ids.filter((id) => !byId.has(id)),
    };
  },

  async add_gear_items(args, key) {
    const items = objectList(args, 'items', 100).map((input) => {
      const row: Args = { name: requiredText(input, 'name', 200) };
      const category = optionalText(input, 'category', 100);
      if (category !== undefined) row.category = category.trim();
      const weight = optionalNumber(input, 'weight', 0, 1_000_000);
      if (weight !== undefined) {
        row.weight = weight;
        row.weight_unit = optionalUnit(input) ?? 'oz';
      }
      const description = optionalText(input, 'description', 5000);
      if (description !== undefined) row.description = description;
      return row;
    });
    const saved = await saveGearItems(key, items);
    return { added: saved.map((item) => presentItem(item, true)) };
  },

  async update_gear_items(args, key) {
    const items = objectList(args, 'items', 100).map((input) => {
      const row: Args = { id: requiredText(input, 'id', 100) };
      const name = optionalText(input, 'name', 200);
      if (name !== undefined && name.trim()) row.name = name.trim();
      if ('category' in input) row.category = input.category === null ? '' : optionalText(input, 'category', 100)?.trim() ?? '';
      if ('weight' in input) row.weight = input.weight === null ? '' : optionalNumber(input, 'weight', 0, 1_000_000);
      if ('weight_unit' in input) row.weight_unit = optionalUnit(input);
      if ('description' in input) row.description = input.description === null ? '' : optionalText(input, 'description', 5000) ?? '';
      return row;
    });
    const saved = await saveGearItems(key, items);
    return { updated: saved.map((item) => presentItem(item, true)) };
  },

  async delete_gear_items(args, key) {
    const ids = textList(args, 'ids', 100, 100);
    if (!ids?.length) throw new ToolError('Pass at least one gear item id in "ids".');
    const deleted = await deleteGearItems(key, ids);
    return { deleted, not_found: ids.filter((id) => !deleted.includes(id)) };
  },

  async list_trips(args, key) {
    const status = typeof args.status === 'string' ? args.status : null;
    const words = typeof args.query === 'string' ? args.query.toLowerCase().split(/\s+/).filter(Boolean) : [];
    const trips = (await listTrips(key)).filter((trip) => {
      const bucket = tripStatus(trip);
      if (status && status !== 'all' ? bucket !== status : !status && bucket === 'template') return false;
      if (words.length === 0) return true;
      const haystack = [
        trip.name,
        ...(trip.tags ?? []),
        ...trip.people.map((person) => person.name),
        ...(trip.days ?? []).map((day) => day.location),
      ].join(' ').toLowerCase();
      return words.every((word) => haystack.includes(word));
    });
    return { count: trips.length, trips: trips.map(presentTripSummary) };
  },

  async get_trip(args, key) {
    const id = requireTripId(args);
    const [trip, checklists] = await Promise.all([
      getTrip(key, id),
      // Leave checklists out if the checklists migration hasn't been run yet.
      getTripChecklists(key, id).catch((error) => {
        if (error instanceof ConfigError) return null;
        throw error;
      }),
    ]);
    return {
      ...presentTrip(trip),
      ...(checklists ? { checklists: checklists.map((checklist) => presentChecklistSummary(checklist, trip)) } : {}),
    };
  },

  async create_trip(args, key) {
    const name = requiredText(args, 'name', 200);
    const startDate = optionalDate(args, 'start_date') ?? '';
    const caltopoUrl = optionalCaltopo(args) ?? '';
    const tags = textList(args, 'tags', 30, 50) ?? [];
    const peopleNames = textList(args, 'people', 50, 100) ?? [];
    const dayInputs = args.days === undefined ? [] : objectList(args, 'days', 60);
    const source = typeof args.copy_packing_list_from === 'string' && args.copy_packing_list_from
      ? await getTrip(key, args.copy_packing_list_from)
      : null;

    const draft: StoredTrip = {
      id: '',
      name,
      startDate,
      caltopoUrl,
      tags,
      people: [],
      days: dayInputs.map(buildDay),
      categories: source
        ? copyPackingList(source)
        : INITIAL_CATEGORIES.map((category) => ({ id: randomUUID(), name: category, items: [], isPermanent: false })),
      completed: false,
      isTemplate: false,
      isOwner: true,
      lastModified: null,
    };
    addPeople(draft, peopleNames);
    const id = await createTrip(key, draft);
    return { created: presentTrip({ ...draft, id }) };
  },

  async update_trip(args, key) {
    const id = requireTripId(args);
    const name = optionalText(args, 'name', 200)?.trim();
    const startDate = optionalDate(args, 'start_date');
    const caltopoUrl = optionalCaltopo(args);
    const tags = textList(args, 'tags', 30, 50);
    const completed = optionalBoolean(args, 'completed');
    const add = textList(args, 'add_people', 50, 100);
    const remove = textList(args, 'remove_people', 50, 100);
    const renames = args.rename_people === undefined ? [] : objectList(args, 'rename_people', 50);

    const { trip } = await updateTrip(key, id, (draft) => {
      if (name) draft.name = name;
      if (startDate !== undefined) draft.startDate = startDate;
      if (caltopoUrl !== undefined) draft.caltopoUrl = caltopoUrl;
      if (tags !== undefined) draft.tags = tags;
      if (completed !== undefined) draft.completed = completed;
      for (const rename of renames) findPerson(draft, rename.person).name = requiredText(rename, 'name', 100);
      if (remove?.length) {
        const removed = new Set(remove.map((ref) => findPerson(draft, ref).id));
        draft.people = draft.people.filter((person) => !removed.has(person.id));
        for (const category of draft.categories) {
          for (const item of category.items) {
            for (const personId of removed) delete item.personStatuses[personId];
            if (item.broughtByPersonId && removed.has(item.broughtByPersonId)) item.broughtByPersonId = undefined;
            if (item.carriedByPersonId && removed.has(item.carriedByPersonId)) item.carriedByPersonId = undefined;
            if (item.forPersonIds) item.forPersonIds = item.forPersonIds.filter((personId) => !removed.has(personId));
          }
        }
      }
      if (add?.length) addPeople(draft, add);
    });
    return { updated: presentTripSummary(trip), people: trip.people.map((person) => ({ id: person.id, name: person.name })) };
  },

  async add_trip_days(args, key) {
    const id = requireTripId(args);
    const newDays = objectList(args, 'days', 60).map(buildDay);
    const after = optionalNumber(args, 'after_day', 0, 1000);
    const { trip } = await updateTrip(key, id, (draft) => {
      const days = [...(draft.days ?? [])];
      if (days.length + newDays.length > 120) throw new ToolError('A trip can have at most 120 days.');
      const position = after === undefined ? days.length : Math.min(Math.floor(after), days.length);
      days.splice(position, 0, ...newDays);
      draft.days = days;
    });
    return { itinerary: (trip.days ?? []).map((day, index) => presentDay(trip, day, index)) };
  },

  async update_trip_day(args, key) {
    const id = requireTripId(args);
    const location = optionalText(args, 'location', 300);
    const description = optionalText(args, 'description', 5000);
    const notes = optionalText(args, 'notes', 20000);
    const weatherLinks = optionalText(args, 'weather_links', 5000);
    const activities = activityList(args);
    const { trip, result } = await updateTrip(key, id, (draft) => {
      const { day, index } = findDay(draft, args.day);
      const updated: TripDay = { ...day };
      if (location !== undefined) updated.location = location.trim();
      if (description !== undefined) updated.description = description;
      if (notes !== undefined) updated.notes = notes;
      if (weatherLinks !== undefined) updated.weatherLinks = weatherLinks;
      if (activities !== undefined) updated.activities = activities;
      draft.days = (draft.days ?? []).map((entry, position) => (position === index ? updated : entry));
      return index;
    });
    return { updated: presentDay(trip, (trip.days ?? [])[result], result) };
  },

  async remove_trip_days(args, key) {
    const id = requireTripId(args);
    if (!Array.isArray(args.days) || args.days.length === 0) throw new ToolError('Pass the days to remove in "days".');
    const refs = args.days as unknown[];
    const { trip, result } = await updateTrip(key, id, (draft) => {
      const removed = new Set(refs.map((ref) => findDay(draft, ref).index));
      const removedDays = (draft.days ?? []).filter((_, index) => removed.has(index));
      draft.days = (draft.days ?? []).filter((_, index) => !removed.has(index));
      return removedDays.map((day) => day.location || day.id);
    });
    return { removed: result, itinerary: (trip.days ?? []).map((day, index) => presentDay(trip, day, index)) };
  },

  async get_packing_list(args, key) {
    return presentPackingList(await getTrip(key, requireTripId(args)), args);
  },

  async add_packing_items(args, key) {
    const id = requireTripId(args);
    const inputs = objectList(args, 'items', 200);
    const gear = await gearMap(key, inputs);
    const { trip, result } = await updateTrip(key, id, (draft) => {
      if (itemCount(draft) + inputs.length > MAX_ITEMS_PER_TRIP) throw new ToolError(`A packing list can have at most ${MAX_ITEMS_PER_TRIP} items.`);
      return inputs.map((input) => {
        const category = findOrAddCategory(draft, requiredText(input, 'category', 100));
        const item: Item = { id: randomUUID(), name: '', personStatuses: {}, isGroupGear: false, quantity: 1 };
        applyItemFields(draft, item, input, gear);
        if (!item.name) throw new ToolError('Each new packing item needs a name or a gear_item_id.');
        category.items.push(item);
        return item.id;
      });
    });
    return { added: presentItemsById(trip, result) };
  },

  async update_packing_items(args, key) {
    const id = requireTripId(args);
    const inputs = objectList(args, 'items', 200);
    const gear = await gearMap(key, inputs);
    const { trip, result } = await updateTrip(key, id, (draft) => inputs.map((input) => {
      const found = findItem(draft, input.item_id);
      const item: Item = { ...found.item };
      applyItemFields(draft, item, input, gear);
      found.category.items = found.category.items.map((entry) => (entry.id === item.id ? item : entry));
      if (typeof input.category === 'string' && input.category.trim()) {
        const target = findOrAddCategory(draft, input.category);
        if (target !== found.category) {
          found.category.items = found.category.items.filter((entry) => entry.id !== item.id);
          target.items.push(item);
        }
      }
      return item.id;
    }));
    return { updated: presentItemsById(trip, result) };
  },

  async set_packing_status(args, key) {
    const id = requireTripId(args);
    const status = parseStatus(args.status);
    const itemIds = textList(args, 'item_ids', 2000, 100);
    const categoryRef = optionalText(args, 'category', 100)?.trim();
    const allItems = optionalBoolean(args, 'all_items') === true;
    if (!itemIds?.length && !categoryRef && !allItems) throw new ToolError('Choose items with "item_ids", "category" or "all_items": true.');

    const { result } = await updateTrip(key, id, (draft) => {
      if (draft.people.length === 0) throw new ToolError('This trip has no people yet. Add people with update_trip first.');
      let people: Person[];
      if (typeof args.person === 'string' && args.person.trim().toLowerCase() === 'everyone') people = draft.people;
      else if (args.person !== undefined) people = [findPerson(draft, args.person)];
      else if (draft.people.length === 1) people = draft.people;
      else throw new ToolError(`Say whose status to set with "person" (${draft.people.map((person) => person.name).join(', ')}, or "everyone").`);

      const targets: Item[] = [];
      if (allItems) draft.categories.forEach((category) => targets.push(...category.items));
      if (categoryRef) {
        const category = draft.categories.find((entry) => entry.id === categoryRef || entry.name.toLowerCase() === categoryRef.toLowerCase());
        if (!category) throw new ToolError(`No category "${categoryRef}". Categories: ${draft.categories.map((entry) => entry.name).join(', ')}.`);
        targets.push(...category.items);
      }
      for (const itemId of itemIds ?? []) targets.push(findItem(draft, itemId).item);

      const unique = [...new Set(targets)];
      for (const item of unique) {
        item.personStatuses = { ...item.personStatuses };
        for (const person of people) item.personStatuses[person.id] = status;
      }
      return { items: unique.map((item) => item.name), people: people.map((person) => person.name) };
    });
    return { status: statusLabel(status), set_for: result.people, items_changed: result.items.length, items: result.items.slice(0, 100) };
  },

  async remove_packing_items(args, key) {
    const id = requireTripId(args);
    const itemIds = textList(args, 'item_ids', 2000, 100);
    if (!itemIds?.length) throw new ToolError('Pass the items to remove in "item_ids".');
    const { result } = await updateTrip(key, id, (draft) => {
      const names = itemIds.map((itemId) => findItem(draft, itemId).item.name);
      const removed = new Set(itemIds);
      for (const category of draft.categories) category.items = category.items.filter((item) => !removed.has(item.id));
      return names;
    });
    return { removed: result };
  },

  async list_checklists(args, key) {
    const words = typeof args.query === 'string' ? args.query.toLowerCase().split(/\s+/).filter(Boolean) : [];
    const includeItems = optionalBoolean(args, 'include_items') === true;
    const checklists = (await listChecklists(key)).filter((checklist) => {
      if (words.length === 0) return true;
      const haystack = [checklist.name, checklist.description, ...checklist.items.map((item) => item.text)].join(' ').toLowerCase();
      return words.every((word) => haystack.includes(word));
    });
    return {
      count: checklists.length,
      checklists: checklists.map((checklist) => (includeItems ? presentChecklist(checklist) : presentChecklistSummary(checklist, null))),
    };
  },

  async get_checklist(args, key) {
    const ids = textList(args, 'ids', 50, 100) ?? [];
    if (ids.length === 0) throw new ToolError('Pass at least one checklist id in "ids".');
    const byId = new Map((await listChecklists(key)).map((checklist) => [checklist.id, checklist]));
    return {
      checklists: ids.filter((id) => byId.has(id)).map((id) => presentChecklist(byId.get(id)!)),
      not_found: ids.filter((id) => !byId.has(id)),
    };
  },

  async get_trip_checklists(args, key) {
    const id = requireTripId(args);
    const [trip, checklists] = await Promise.all([getTrip(key, id), getTripChecklists(key, id)]);
    const person = args.person !== undefined && args.person !== null ? findPerson(trip, args.person) : null;
    return {
      people: trip.people.map((entry) => entry.name),
      next_steps: person ? { [person.name]: nextSteps(checklists, trip)[person.name] ?? null } : nextSteps(checklists, trip),
      count: checklists.length,
      checklists: checklists.map((checklist) => presentTripChecklist(checklist, trip, person?.id)),
    };
  },

  async create_checklist(args, key) {
    const name = requiredText(args, 'name', 200);
    const description = optionalText(args, 'description', 5000)?.trim() ?? '';
    const items = insertChecklistItems([], newChecklistItems(args, 'items'), 0);
    if (items.length > MAX_CHECKLIST_ITEMS) throw new ToolError(`A checklist can have at most ${MAX_CHECKLIST_ITEMS} items.`);
    const tripIds = textList(args, 'link_to_trips', 50, 100) ?? [];
    const created = await createChecklist(key, { name, description, items });
    const linked: string[] = [];
    const failed: { trip_id: string; error: string }[] = [];
    for (const tripId of tripIds) {
      try {
        await setTripChecklistLink(key, tripId, created.id, true);
        linked.push(tripId);
      } catch (error) {
        if (!(error instanceof ToolError)) throw error;
        failed.push({ trip_id: tripId, error: error.message });
      }
    }
    return {
      created: { ...presentChecklist(created), linked_trips: undefined },
      ...(tripIds.length ? { linked_to_trips: linked } : {}),
      ...(failed.length ? { could_not_link: failed } : {}),
    };
  },

  async update_checklist(args, key) {
    const id = requiredText(args, 'checklist_id', 100);
    const name = optionalText(args, 'name', 200)?.trim();
    const description = optionalText(args, 'description', 5000);
    const added = newChecklistItems(args, 'add_items');
    const after = optionalText(args, 'add_after_item_id', 100);
    const edits = args.edit_items === undefined ? [] : objectList(args, 'edit_items', MAX_CHECKLIST_ITEMS);
    const removeIds = textList(args, 'remove_item_ids', MAX_CHECKLIST_ITEMS, 100) ?? [];
    const order = textList(args, 'item_order', MAX_CHECKLIST_ITEMS, 100);

    const { checklist } = await updateChecklist(key, id, (draft) => {
      if (name) draft.name = name;
      if (description !== undefined) draft.description = description.trim();
      const moves: { itemId: string; phase: string }[] = [];
      for (const edit of edits) {
        const item = findChecklistItem(draft, edit.item_id);
        const text = optionalText(edit, 'text', 1000)?.trim();
        if (text) item.text = text;
        if (edit.assignees !== undefined) {
          const assignees = textList(edit, 'assignees', 50, 100) ?? [];
          if (item.heading) throw new ToolError('A phase heading cannot have assignees.');
          if (assignees.length) item.assignees = assignees;
          else delete item.assignees;
        }
        const mode = optionalMode(edit);
        if (mode === 'any') item.mode = 'any';
        else if (mode === 'each') delete item.mode;
        const phase = optionalText(edit, 'phase', 200);
        if (phase !== undefined) moves.push({ itemId: item.id, phase: phase.trim() });
      }
      for (const itemId of removeIds) findChecklistItem(draft, itemId);
      draft.items = draft.items.filter((item) => !removeIds.includes(item.id));
      if (order) {
        const byId = new Map(draft.items.map((item) => [item.id, item]));
        const listed = order.map((itemId) => {
          const item = byId.get(itemId);
          if (!item) throw new ToolError(`No item "${itemId}" in checklist "${draft.name}".`);
          return item;
        });
        const listedIds = new Set(order);
        draft.items = [...new Set(listed), ...draft.items.filter((item) => !listedIds.has(item.id))];
      }
      for (const { itemId, phase } of moves) {
        const item = draft.items.find((entry) => entry.id === itemId);
        if (!item || item.heading) continue;
        draft.items = draft.items.filter((entry) => entry.id !== itemId);
        if (phase) {
          draft.items = insertChecklistItems(draft.items, [{ item, phase }], draft.items.length);
        } else {
          const firstHeading = draft.items.findIndex((entry) => entry.heading);
          draft.items.splice(firstHeading < 0 ? draft.items.length : firstHeading, 0, item);
        }
      }
      if (added.length) {
        const position = after ? draft.items.indexOf(findChecklistItem(draft, after)) + 1 : draft.items.length;
        draft.items = insertChecklistItems(draft.items, added, position);
      }
      if (draft.items.length > MAX_CHECKLIST_ITEMS) throw new ToolError(`A checklist can have at most ${MAX_CHECKLIST_ITEMS} items.`);
    });
    return { updated: presentChecklist(checklist) };
  },

  async delete_checklist(args, key) {
    const name = await deleteChecklist(key, requiredText(args, 'checklist_id', 100));
    return { deleted: name };
  },

  async link_checklist(args, key) {
    const tripIdValue = requireTripId(args);
    const checklistId = requiredText(args, 'checklist_id', 100);
    const added = await setTripChecklistLink(key, tripIdValue, checklistId, true);
    const [trip, checklists] = await Promise.all([getTrip(key, tripIdValue), getTripChecklists(key, tripIdValue)]);
    return { linked: added ? 'yes' : 'it was already linked', trip_checklists: checklists.map((checklist) => presentChecklistSummary(checklist, trip)) };
  },

  async unlink_checklist(args, key) {
    const tripIdValue = requireTripId(args);
    const checklistId = requiredText(args, 'checklist_id', 100);
    const removed = await setTripChecklistLink(key, tripIdValue, checklistId, false);
    if (!removed) throw new ToolError('That checklist is not linked to this trip.');
    const [trip, checklists] = await Promise.all([getTrip(key, tripIdValue), getTripChecklists(key, tripIdValue)]);
    return { removed: true, trip_checklists: checklists.map((checklist) => presentChecklistSummary(checklist, trip)) };
  },

  async check_checklist_items(args, key) {
    const tripIdValue = requireTripId(args);
    const checklistId = requiredText(args, 'checklist_id', 100);
    const checked = optionalBoolean(args, 'checked') ?? true;
    const allItems = optionalBoolean(args, 'all_items') === true;
    const itemIds = textList(args, 'item_ids', MAX_CHECKLIST_ITEMS, 100) ?? [];
    if (!allItems && itemIds.length === 0) throw new ToolError('Choose items with "item_ids" or "all_items": true.');

    const [trip, checklists] = await Promise.all([getTrip(key, tripIdValue), getTripChecklists(key, tripIdValue)]);
    const checklist = checklists.find((entry) => entry.id === checklistId);
    if (!checklist) throw new ToolError('That checklist is not linked to this trip. Use get_trip_checklists, or link_checklist first.');
    const person = args.person !== undefined && args.person !== null ? findPerson(trip, args.person) : null;
    const items = allItems ? stepsOf(checklist) : itemIds.map((itemId) => findChecklistItem(checklist, itemId)).filter((item) => !item.heading);
    const targets = items.flatMap((item) => {
      const resolved = resolveItemPeople(item, trip.people, checklist.roles, checklist.assignments);
      if (!person) return itemCheckIds(item, resolved);
      if (resolved.perPerson) return resolved.personIds.includes(person.id) ? [personCheckId(item.id, person.id)] : [];
      return allItems && !resolved.personIds.includes(person.id) ? [] : [item.id];
    });
    // Unchecking clears any stale marks of either kind.
    const all = checked ? targets : [...new Set([...targets, ...items.map((item) => item.id)])];
    const nowChecked = all.length ? await setTripChecklistItems(key, tripIdValue, checklistId, all, checked) : checklist.checkedItemIds;
    return { checklist: presentTripChecklist({ ...checklist, checkedItemIds: nowChecked }, trip, person?.id) };
  },

  async assign_checklist_items(args, key) {
    const tripIdValue = requireTripId(args);
    const checklistId = requiredText(args, 'checklist_id', 100);
    const allItems = optionalBoolean(args, 'all_items') === true;
    const itemIds = textList(args, 'item_ids', MAX_CHECKLIST_ITEMS, 100) ?? [];
    const reset = optionalBoolean(args, 'reset') === true;
    if (!allItems && itemIds.length === 0) throw new ToolError('Choose items with "item_ids" or "all_items": true.');
    if (!reset && args.people === undefined) throw new ToolError('Pass "people" (a list, [] for nobody) or "reset": true.');

    const [trip, checklists] = await Promise.all([getTrip(key, tripIdValue), getTripChecklists(key, tripIdValue)]);
    const checklist = checklists.find((entry) => entry.id === checklistId);
    if (!checklist) throw new ToolError('That checklist is not linked to this trip. Use get_trip_checklists, or link_checklist first.');
    const items = allItems ? stepsOf(checklist) : itemIds.map((itemId) => findChecklistItem(checklist, itemId));
    if (items.some((item) => item.heading)) throw new ToolError('Phase headings cannot be assigned.');
    const personIds = reset ? null : [...new Set((textList(args, 'people', 50, 100) ?? []).map((ref) => findPerson(trip, ref).id))];
    const assignments = await setTripChecklistAssignees(key, tripIdValue, checklistId, items.map((item) => item.id), personIds);
    return { checklist: presentTripChecklist({ ...checklist, assignments }, trip) };
  },

  async set_checklist_role(args, key) {
    const tripIdValue = requireTripId(args);
    const role = requiredText(args, 'role', 100);
    if (roleKey(role) === EVERYONE) throw new ToolError('"Everyone" always means every person on the trip.');
    const trip = await getTrip(key, tripIdValue);
    if (trip.people.some((person) => roleKey(person.name) === roleKey(role))) {
      throw new ToolError(`"${role}" is the name of a person on this trip, so it already matches them.`);
    }
    const person = args.person === null || args.person === undefined || args.person === '' ? null : findPerson(trip, args.person);
    const roles = await setTripChecklistRole(key, tripIdValue, role, person?.id ?? null);
    const names = new Map(trip.people.map((entry) => [entry.id, entry.name]));
    return { roles: Object.fromEntries(Object.entries(roles).map(([name, id]) => [name, names.get(id) ?? id])) };
  },
};

export async function runTool(name: string, args: Args, accessKey: string): Promise<ToolResult> {
  const handler = HANDLERS[name];
  if (!handler || !TOOLS.some((definition) => definition.name === name)) return errorResult(`Unknown tool: ${name}`);
  return textResult(await handler(args, accessKey));
}
