// Reading and writing trips in Supabase without losing edits made elsewhere
// (another device, a helper, or the Claude connector).
//
// A save only goes through if the trip in Supabase is still the version this
// device started from (same last_modified). If it changed meanwhile, the two
// versions are merged (see syncMerge.ts) and the person is asked only when the
// same part was changed in both places.

import { confirmDialog } from './dialogs';
import { describeTripConflicts, mergeRecords, type Prefer } from './syncMerge';
import { supabase } from './supabaseClient';
import { normalizeTripCategories } from './tripUtils';
import type { Trip } from './types';

export const rowToTrip = (row: Record<string, any>): Trip => normalizeTripCategories({ // eslint-disable-line @typescript-eslint/no-explicit-any -- a Supabase row
  id: row.id,
  name: row.name,
  people: row.people || [],
  categories: row.categories || [],
  tags: row.tags || [],
  isTemplate: row.is_template === true,
  completed: row.completed === true,
  isPublic: row.is_public === true,
  startDate: row.start_date || '',
  days: row.days || [],
  caltopoUrl: row.caltopo_url || '',
  photosUrl: row.photos_url || '',
  weatherStatus: row.weather_status,
  weatherData: row.weather_data || {},
  lastWeatherUpdate: row.last_weather_update ? Number(row.last_weather_update) : undefined,
  debriefDiscussions: row.debrief_discussions || [],
  debriefStravaEmbeds: row.debrief_strava_embeds || [],
  userId: row.user_id,
  sharedWith: row.shared_with || [],
  lastModified: Number(row.last_modified || Date.now()),
});

export const tripToRow = (trip: Trip, fallbackUserId: string) => ({
  id: trip.id,
  name: trip.name,
  people: trip.people,
  categories: trip.categories,
  tags: trip.tags || [],
  is_template: trip.isTemplate || false,
  completed: trip.completed || false,
  is_public: trip.isPublic || false,
  start_date: trip.startDate || '',
  days: trip.days || [],
  caltopo_url: trip.caltopoUrl || '',
  debrief_discussions: trip.debriefDiscussions || [],
  debrief_strava_embeds: trip.debriefStravaEmbeds || [],
  user_id: trip.userId || fallbackUserId,
  shared_with: trip.sharedWith || [],
  last_modified: trip.lastModified,
});

export async function fetchTrip(id: string): Promise<{ trip: Trip | null; error: { message: string } | null }> {
  const { data, error } = await supabase.from('trips').select('*').eq('id', id).maybeSingle();
  return { trip: data ? rowToTrip(data) : null, error };
}

// Each device refreshes weather on its own, so it never counts as a conflict.
const AUTO_MINE = ['weatherStatus', 'weatherData', 'lastWeatherUpdate', 'lastModified'];

/** Asks which version to keep for parts changed both here and online. */
export async function askWhichVersion(name: string, parts: string, offline: boolean): Promise<Prefer> {
  const keepMine = await confirmDialog({
    title: `“${name || 'Untitled'}” was also changed online`,
    message: `${offline ? 'While you were offline, ' : ''}${parts} ${offline ? 'was' : 'were'} changed both here and somewhere else (another device, someone you share with, or Claude). Everything else was combined. Which version of ${parts} should be kept?`,
    confirmLabel: 'Keep mine',
    cancelLabel: 'Use the online version',
  });
  return keepMine ? 'mine' : 'theirs';
}

export type TripSaveResult =
  /** Saved. `trip` is what Supabase has now (merged if it had changed). */
  | { status: 'saved'; trip: Trip; merged: boolean }
  /** The trip is gone online (deleted, or no longer shared with this person). */
  | { status: 'gone' }
  | { status: 'error'; error: { message: string } };

/**
 * Saves `mine`, which was edited from `base` (the version last loaded from or
 * saved to Supabase; undefined for a trip made on this device).
 */
export async function saveTripSafely(
  mine: Trip,
  base: Trip | undefined,
  userId: string,
  options: { offline?: boolean } = {},
): Promise<TripSaveResult> {
  let expected = base;
  let toSave = mine;
  let merged = false;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (!expected) {
      // New on this device: insert, unless it's already there (sent earlier).
      const { error } = await supabase.from('trips').insert(tripToRow(toSave, userId));
      if (!error) return { status: 'saved', trip: toSave, merged };
      if (error.code !== '23505') return { status: 'error', error };
    } else {
      const { data, error } = await supabase
        .from('trips')
        .update(tripToRow(toSave, userId))
        .eq('id', toSave.id)
        .eq('last_modified', expected.lastModified)
        .select('id');
      if (error) return { status: 'error', error };
      if (data && data.length > 0) return { status: 'saved', trip: toSave, merged };
    }
    // Changed (or removed) online since `expected`: merge with what's there.
    const { trip: theirs, error } = await fetchTrip(mine.id);
    if (error) return { status: 'error', error };
    if (!theirs) return { status: 'gone' };
    let result = mergeRecords(base, mine, theirs, 'mine', AUTO_MINE);
    if (result.conflicts.length > 0) {
      const prefer = await askWhichVersion(mine.name, describeTripConflicts(result.conflicts), Boolean(options.offline));
      if (prefer === 'theirs') result = mergeRecords(base, mine, theirs, 'theirs', AUTO_MINE);
    }
    toSave = normalizeTripCategories({ ...result.merged, id: mine.id, lastModified: Math.max(Date.now(), theirs.lastModified + 1) });
    expected = theirs;
    merged = true;
  }
  return { status: 'error', error: { message: 'The trip kept changing online. Try again in a moment.' } };
}
