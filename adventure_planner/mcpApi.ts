// Data access for the /api/mcp connector and the /api/gear JSON link.
//
// The server only has the Supabase anon key. Every call goes to a SECURITY
// DEFINER function that turns the user's access key into its owner and only
// touches that owner's gear and the trips they can open in the app (see
// supabase/migrations/20261203_add_gear_closet_access_tokens.sql and
// 20261226_add_mcp_read_write.sql). The service role key is never used here.

import type { ChecklistItem, Trip } from './src/types.js';
import { normalizeChecklistItem, toAssignments, toRoles } from './src/checklistPeople.js';

export class AuthError extends Error {}
export class ConfigError extends Error {}
/** A problem the caller can fix (bad input, unknown id, read-only key). Shown to the model as is. */
export class ToolError extends Error {}
export class ConflictError extends Error {}

const READ_WRITE_MIGRATION = '20261226_add_mcp_read_write.sql';
const CHECKLISTS_MIGRATION = '20261228_add_checklists.sql';
const CHECKLIST_ASSIGNMENTS_MIGRATION = '20261229_add_checklist_assignments.sql';
const ASSIGNMENT_FUNCTIONS = ['mcp_set_trip_checklist_assignees', 'mcp_set_trip_checklist_role'];

function supabaseConfig() {
  const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL)?.replace(/\/$/, '');
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !anonKey) throw new ConfigError('Adventure Planner access is not configured on the server yet.');
  return { url, anonKey };
}

/** Calls a database function with the anon key and maps its errors. */
export async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const { url, anonKey } = supabaseConfig();
  const response = await fetch(`${url}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(15_000),
  });
  if (response.ok) {
    const text = await response.text();
    return (text ? JSON.parse(text) : null) as T;
  }

  const raw = await response.text().catch(() => '');
  let parsed: { message?: string; code?: string } = {};
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    parsed = { message: raw };
  }
  const message = parsed.message ?? '';
  const code = parsed.code ?? '';

  if (message.startsWith('ap_key_invalid')) {
    throw new AuthError('This access key is not valid. Create a new one in Adventure Planner under Settings → Connect Claude and other apps.');
  }
  if (message.startsWith('ap_key_read_only')) {
    throw new ToolError('This access key is read-only. To allow changes, create a new key in Adventure Planner under Settings → Connect Claude and other apps with "Allow edits" turned on, and update the connector URL.');
  }
  if (message.startsWith('ap_not_found')) {
    throw new ToolError(`Not found or not yours: ${message.replace(/^ap_not_found:\s*/, '')}`);
  }
  if (message.startsWith('ap_conflict')) throw new ConflictError('The data changed while saving.');
  if (message.startsWith('ap_invalid')) throw new ToolError(message.replace(/^ap_invalid:\s*/, ''));
  if (code === 'PGRST202' || code === '42883') {
    console.error(`Supabase function ${name} is missing:`, raw);
    const migration = ASSIGNMENT_FUNCTIONS.includes(name)
      ? CHECKLIST_ASSIGNMENTS_MIGRATION
      : name.includes('checklist') ? CHECKLISTS_MIGRATION : READ_WRITE_MIGRATION;
    throw new ConfigError(`This feature needs a database update. Run ${migration} in Supabase.`);
  }
  console.error(`Supabase ${name} failed:`, response.status, raw);
  throw new Error('Adventure Planner could not be reached. Try again shortly.');
}

// ---------- gear ----------

export interface GearItem {
  id: string;
  name: string;
  category: string | null;
  weight: number | null;
  weight_unit: string | null;
  description: string | null;
  last_modified: number | null;
}

export function toGearItem(row: Record<string, unknown>): GearItem {
  return {
    id: String(row.id),
    name: String(row.name ?? ''),
    category: typeof row.category === 'string' && row.category ? row.category : null,
    weight: row.weight !== null && row.weight !== undefined && row.weight !== '' && Number.isFinite(Number(row.weight))
      ? Number(row.weight)
      : null,
    weight_unit: typeof row.weight_unit === 'string' && row.weight_unit ? row.weight_unit : null,
    description: typeof row.description === 'string' && row.description ? row.description : null,
    last_modified: row.last_modified !== null && row.last_modified !== undefined ? Number(row.last_modified) : null,
  };
}

export async function fetchGearCloset(accessKey: string | undefined): Promise<GearItem[]> {
  if (!accessKey) throw new AuthError('Missing access key.');
  const data = await rpc<unknown>('get_gear_closet_by_token', { p_token: accessKey });
  if (!Array.isArray(data)) throw new AuthError('This access key is not valid. Create a new one in Adventure Planner under Settings → Connect Claude and other apps.');
  return data.map((row: Record<string, unknown>) => toGearItem(row));
}

export async function fetchKeyInfo(accessKey: string): Promise<{ canWrite: boolean }> {
  try {
    const info = await rpc<{ can_write?: boolean }>('mcp_key_info', { p_token: accessKey });
    return { canWrite: info?.can_write === true };
  } catch (error) {
    // Before the read/write migration runs, keys are read-only.
    if (error instanceof ConfigError) return { canWrite: false };
    throw error;
  }
}

export async function saveGearItems(accessKey: string, items: Record<string, unknown>[]): Promise<GearItem[]> {
  const rows = await rpc<Record<string, unknown>[]>('mcp_save_gear_items', { p_token: accessKey, p_items: items });
  return (rows ?? []).map(toGearItem);
}

export async function deleteGearItems(accessKey: string, ids: string[]): Promise<string[]> {
  return (await rpc<string[]>('mcp_delete_gear_items', { p_token: accessKey, p_ids: ids })) ?? [];
}

// ---------- trips ----------

export interface StoredTrip extends Pick<Trip, 'id' | 'name' | 'people' | 'categories' | 'days' | 'tags'> {
  startDate: string;
  caltopoUrl: string;
  completed: boolean;
  isTemplate: boolean;
  isOwner: boolean;
  lastModified: number | null;
}

const asArray = <T>(value: unknown): T[] => (Array.isArray(value) ? value as T[] : []);

function toStoredTrip(row: Record<string, unknown>): StoredTrip {
  return {
    id: String(row.id),
    name: String(row.name ?? ''),
    startDate: typeof row.start_date === 'string' ? row.start_date : '',
    caltopoUrl: typeof row.caltopo_url === 'string' ? row.caltopo_url : '',
    people: asArray<Trip['people'][number]>(row.people),
    categories: asArray<Trip['categories'][number]>(row.categories).map((category) => ({
      ...category,
      items: asArray<Trip['categories'][number]['items'][number]>(category.items).map((item) => ({
        ...item,
        personStatuses: item.personStatuses && typeof item.personStatuses === 'object' ? item.personStatuses : {},
      })),
    })),
    days: asArray<NonNullable<Trip['days']>[number]>(row.days),
    tags: asArray<string>(row.tags).filter((tag) => typeof tag === 'string'),
    completed: row.completed === true,
    isTemplate: row.is_template === true,
    isOwner: row.is_owner === true,
    lastModified: row.last_modified === null || row.last_modified === undefined ? null : Number(row.last_modified),
  };
}

export async function listTrips(accessKey: string): Promise<StoredTrip[]> {
  const rows = await rpc<Record<string, unknown>[]>('mcp_list_trips', { p_token: accessKey });
  return (rows ?? []).map(toStoredTrip);
}

export async function getTrip(accessKey: string, tripId: string): Promise<StoredTrip> {
  return toStoredTrip(await rpc<Record<string, unknown>>('mcp_get_trip', { p_token: accessKey, p_trip_id: tripId }));
}

function tripPayload(trip: StoredTrip) {
  return {
    name: trip.name,
    people: trip.people,
    categories: trip.categories,
    days: trip.days ?? [],
    tags: trip.tags ?? [],
    start_date: trip.startDate,
    caltopo_url: trip.caltopoUrl,
    completed: trip.completed,
  };
}

/**
 * Loads a trip, applies `change`, and saves it only if nobody else saved the
 * trip in between (otherwise reloads and tries again), so edits made in the
 * app at the same time are not lost.
 */
export async function updateTrip<R>(
  accessKey: string,
  tripId: string,
  change: (trip: StoredTrip) => R,
): Promise<{ trip: StoredTrip; result: R }> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const trip = await getTrip(accessKey, tripId);
    const result = change(trip);
    try {
      const lastModified = await rpc<number>('mcp_save_trip', {
        p_token: accessKey,
        p_trip_id: tripId,
        p_trip: tripPayload(trip),
        p_expected_last_modified: trip.lastModified,
      });
      return { trip: { ...trip, lastModified: Number(lastModified) }, result };
    } catch (error) {
      if (!(error instanceof ConflictError)) throw error;
    }
  }
  throw new ToolError('The trip kept changing while saving (it is probably being edited in the app). Try again in a moment.');
}

export async function createTrip(accessKey: string, trip: Omit<StoredTrip, 'id' | 'isOwner' | 'isTemplate' | 'lastModified'>): Promise<string> {
  return rpc<string>('mcp_create_trip', {
    p_token: accessKey,
    p_trip: tripPayload({ ...trip, id: '', isOwner: true, isTemplate: false, lastModified: null }),
  });
}

// ---------- checklists ----------

export type ChecklistItemData = ChecklistItem;

export interface StoredChecklist {
  id: string;
  name: string;
  description: string;
  items: ChecklistItemData[];
  isOwner: boolean;
  lastModified: number | null;
  /** Trips it is linked to (mcp_list_checklists only). */
  trips: { id: string; name: string; isTemplate: boolean }[];
  /** Items checked on one trip (mcp_get_trip_checklists only). */
  checkedItemIds: string[];
  /** This trip's own people per item (mcp_get_trip_checklists only). */
  assignments: Record<string, string[]>;
  /** Who plays each role on the trip (mcp_get_trip_checklists only). */
  roles: Record<string, string>;
}

function toStoredChecklist(row: Record<string, unknown>): StoredChecklist {
  return {
    id: String(row.id),
    name: String(row.name ?? ''),
    description: typeof row.description === 'string' ? row.description : '',
    items: asArray<Record<string, unknown>>(row.items)
      .filter((item) => item && typeof item === 'object' && item.id !== undefined)
      .map(normalizeChecklistItem),
    isOwner: row.is_owner === true,
    lastModified: row.last_modified === null || row.last_modified === undefined ? null : Number(row.last_modified),
    trips: asArray<Record<string, unknown>>(row.trips).map((trip) => ({
      id: String(trip.id),
      name: String(trip.name ?? ''),
      isTemplate: trip.is_template === true,
    })),
    checkedItemIds: asArray<unknown>(row.checked_item_ids).map(String),
    assignments: toAssignments(row.assignments),
    roles: toRoles(row.roles),
  };
}

export async function listChecklists(accessKey: string): Promise<StoredChecklist[]> {
  const rows = await rpc<Record<string, unknown>[]>('mcp_list_checklists', { p_token: accessKey });
  return (rows ?? []).map(toStoredChecklist);
}

export async function getChecklist(accessKey: string, checklistId: string): Promise<StoredChecklist> {
  const found = (await listChecklists(accessKey)).find((checklist) => checklist.id === checklistId);
  if (!found) throw new ToolError(`Not found or not yours: checklist ${checklistId}`);
  return found;
}

export async function createChecklist(
  accessKey: string,
  checklist: Pick<StoredChecklist, 'name' | 'description' | 'items'>,
): Promise<StoredChecklist> {
  return toStoredChecklist(await rpc<Record<string, unknown>>('mcp_save_checklist', {
    p_token: accessKey,
    p_checklist: { name: checklist.name, description: checklist.description, items: checklist.items },
    p_expected_last_modified: null,
  }));
}

/**
 * Loads a checklist, applies `change`, and saves it only if nobody else saved
 * it in between (otherwise reloads and tries again).
 */
export async function updateChecklist<R>(
  accessKey: string,
  checklistId: string,
  change: (checklist: StoredChecklist) => R,
): Promise<{ checklist: StoredChecklist; result: R }> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const checklist = await getChecklist(accessKey, checklistId);
    const result = change(checklist);
    try {
      const saved = toStoredChecklist(await rpc<Record<string, unknown>>('mcp_save_checklist', {
        p_token: accessKey,
        p_checklist: { id: checklist.id, name: checklist.name, description: checklist.description, items: checklist.items },
        p_expected_last_modified: checklist.lastModified,
      }));
      return { checklist: { ...saved, trips: checklist.trips }, result };
    } catch (error) {
      if (!(error instanceof ConflictError)) throw error;
    }
  }
  throw new ToolError('The checklist kept changing while saving (it is probably being edited in the app). Try again in a moment.');
}

export async function deleteChecklist(accessKey: string, checklistId: string): Promise<string> {
  return rpc<string>('mcp_delete_checklist', { p_token: accessKey, p_checklist_id: checklistId });
}

export async function getTripChecklists(accessKey: string, tripId: string): Promise<StoredChecklist[]> {
  const rows = await rpc<Record<string, unknown>[]>('mcp_get_trip_checklists', { p_token: accessKey, p_trip_id: tripId });
  return (rows ?? []).map(toStoredChecklist);
}

export async function setTripChecklistLink(accessKey: string, tripId: string, checklistId: string, linked: boolean): Promise<boolean> {
  return (await rpc<boolean>('mcp_link_trip_checklist', {
    p_token: accessKey,
    p_trip_id: tripId,
    p_checklist_id: checklistId,
    p_link: linked,
  })) === true;
}

export async function setTripChecklistItems(
  accessKey: string,
  tripId: string,
  checklistId: string,
  itemIds: string[],
  checked: boolean,
): Promise<string[]> {
  return asArray<unknown>(await rpc<unknown>('mcp_set_trip_checklist_items', {
    p_token: accessKey,
    p_trip_id: tripId,
    p_checklist_id: checklistId,
    p_item_ids: itemIds,
    p_checked: checked,
  })).map(String);
}

export async function setTripChecklistAssignees(
  accessKey: string,
  tripId: string,
  checklistId: string,
  itemIds: string[],
  personIds: string[] | null,
): Promise<Record<string, string[]>> {
  return toAssignments(await rpc<unknown>('mcp_set_trip_checklist_assignees', {
    p_token: accessKey,
    p_trip_id: tripId,
    p_checklist_id: checklistId,
    p_item_ids: itemIds,
    p_person_ids: personIds,
  }));
}

export async function setTripChecklistRole(
  accessKey: string,
  tripId: string,
  role: string,
  personId: string | null,
): Promise<Record<string, string>> {
  return toRoles(await rpc<unknown>('mcp_set_trip_checklist_role', {
    p_token: accessKey,
    p_trip_id: tripId,
    p_role: role,
    p_person_id: personId,
  }));
}
