// Checklists: reusable lists that trips link to. Each trip keeps its own
// check marks. Stored in the checklists and trip_checklists tables (see
// supabase/migrations/20261228_add_checklists.sql), separately from trips, so
// trip saves never touch them.

import { supabase } from './supabaseClient';
import type { Checklist, ChecklistItem, TripChecklist } from './types';
import { normalizeChecklistItem, toAssignments, toRoles } from './checklistPeople';

export const CHECKLISTS_MIGRATION = '20261228_add_checklists.sql';
export const CHECKLIST_ASSIGNMENTS_MIGRATION = '20261229_add_checklist_assignments.sql';

/** True when the error means the assignments migration hasn't been run yet. */
export const isMissingAssignments = (error: { code?: string; message?: string } | null) =>
  Boolean(error && (error.code === 'PGRST202' || error.code === '42883' || error.code === '42703'));

/** True when the error means the checklist tables don't exist yet. */
export const isMissingChecklistTables = (error: { code?: string; message?: string } | null) =>
  Boolean(error && (error.code === '42P01' || error.code === 'PGRST205' || error.code === 'PGRST202'
    || /checklists/.test(error.message || '') && /does not exist|schema cache/.test(error.message || '')));

const toItems = (value: unknown): ChecklistItem[] =>
  Array.isArray(value)
    ? value
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .map(normalizeChecklistItem)
    : [];

export const toChecklist = (row: Record<string, unknown>): Checklist => ({
  id: String(row.id),
  userId: String(row.user_id ?? ''),
  name: typeof row.name === 'string' ? row.name : '',
  description: typeof row.description === 'string' ? row.description : '',
  items: toItems(row.items),
  lastModified: Number(row.last_modified || 0),
});

export async function loadMyChecklists(userId: string) {
  const { data, error } = await supabase
    .from('checklists')
    .select('*')
    .eq('user_id', userId)
    .order('name', { ascending: true });
  return { checklists: (data ?? []).map(toChecklist), error };
}

/** The trips (and templates) each checklist is linked to: checklistId -> trip ids. */
export async function loadChecklistLinks(checklistIds: string[]) {
  if (checklistIds.length === 0) return new Map<string, string[]>();
  const { data, error } = await supabase
    .from('trip_checklists')
    .select('trip_id, checklist_id')
    .in('checklist_id', checklistIds);
  if (error) return null;
  const links = new Map<string, string[]>();
  for (const row of data ?? []) {
    const list = links.get(row.checklist_id) ?? [];
    list.push(row.trip_id);
    links.set(row.checklist_id, list);
  }
  return links;
}

export async function saveChecklist(checklist: Checklist) {
  const { error } = await supabase.from('checklists').upsert({
    id: checklist.id,
    user_id: checklist.userId,
    name: checklist.name.trim() || 'Untitled checklist',
    description: checklist.description?.trim() || null,
    items: checklist.items.map(item => normalizeChecklistItem({ ...item })),
    last_modified: checklist.lastModified,
  });
  return { error };
}

export async function deleteChecklist(id: string) {
  const { error } = await supabase.from('checklists').delete().eq('id', id);
  return { error };
}

export async function loadTripChecklists(tripId: string) {
  const { data, error } = await supabase
    .from('trip_checklists')
    .select('*, checklists(*)')
    .eq('trip_id', tripId)
    .order('added_at', { ascending: true });
  const links: TripChecklist[] = (data ?? [])
    .filter(row => row.checklists)
    .map(row => ({
      checklist: toChecklist(row.checklists as unknown as Record<string, unknown>),
      checkedItemIds: Array.isArray(row.checked_item_ids) ? row.checked_item_ids : [],
      assignments: toAssignments(row.assignments),
      roles: toRoles(row.roles),
    }));
  return { links, error };
}

/** The linked checklists of several trips at once: tripId -> links. */
export async function loadTripChecklistsForTrips(tripIds: string[]) {
  const byTrip = new Map<string, TripChecklist[]>();
  // Keep each request's URL short.
  for (let start = 0; start < tripIds.length; start += 100) {
    const { data, error } = await supabase
      .from('trip_checklists')
      .select('*, checklists(*)')
      .in('trip_id', tripIds.slice(start, start + 100))
      .order('added_at', { ascending: true });
    if (error) return { byTrip, error };
    for (const row of data ?? []) {
      if (!row.checklists) continue;
      const list = byTrip.get(row.trip_id) ?? [];
      list.push({
        checklist: toChecklist(row.checklists as unknown as Record<string, unknown>),
        checkedItemIds: Array.isArray(row.checked_item_ids) ? row.checked_item_ids : [],
        assignments: toAssignments(row.assignments),
        roles: toRoles(row.roles),
      });
      byTrip.set(row.trip_id, list);
    }
  }
  return { byTrip, error: null };
}

export async function linkChecklist(tripId: string, checklistId: string) {
  const { error } = await supabase.from('trip_checklists').insert({ trip_id: tripId, checklist_id: checklistId });
  return { error };
}

export async function unlinkChecklist(tripId: string, checklistId: string) {
  const { error } = await supabase.from('trip_checklists').delete().eq('trip_id', tripId).eq('checklist_id', checklistId);
  return { error };
}

export async function setChecklistItemsChecked(tripId: string, checklistId: string, itemIds: string[], checked: boolean) {
  const { data, error } = await supabase.rpc('set_trip_checklist_items', {
    p_trip_id: tripId,
    p_checklist_id: checklistId,
    p_item_ids: itemIds,
    p_checked: checked,
  });
  return { checkedItemIds: Array.isArray(data) ? (data as string[]) : null, error };
}

/** Sets who does items on this trip, or goes back to the checklist's own assignees (null). */
export async function setChecklistItemsAssignees(tripId: string, checklistId: string, itemIds: string[], personIds: string[] | null) {
  const { data, error } = await supabase.rpc('set_trip_checklist_assignees', {
    p_trip_id: tripId,
    p_checklist_id: checklistId,
    p_item_ids: itemIds,
    p_person_ids: personIds,
  });
  return { assignments: data && typeof data === 'object' ? toAssignments(data) : null, error };
}

/** Says who plays a role on this trip (all its checklists), or clears it (null). */
export async function setTripChecklistRole(tripId: string, role: string, personId: string | null) {
  const { data, error } = await supabase.rpc('set_trip_checklist_role', {
    p_trip_id: tripId,
    p_role: role,
    p_person_id: personId,
  });
  return { roles: data && typeof data === 'object' ? toRoles(data) : null, error };
}

/** Links the source trip's checklists to a new trip (copy or template use). */
export async function copyTripChecklists(fromTripId: string, toTripId: string) {
  const { error } = await supabase.rpc('copy_trip_checklists', { p_from_trip_id: fromTripId, p_to_trip_id: toTripId });
  if (error && !isMissingChecklistTables(error)) console.error('Failed to copy checklists:', error);
}
