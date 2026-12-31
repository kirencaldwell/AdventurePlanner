// Three-way merge of a record edited in two places (this device, and online:
// another device or the Claude connector), from the version both started at.
// Parts changed on only one side take that side. Lists of objects with ids
// (packing categories and items, itinerary days, people, checklist items)
// are merged item by item, so ticking one item here and another online keeps
// both. Only a part changed differently on both sides is a conflict; it takes
// `prefer`'s side and its path is reported.

type Json = unknown;

const isPlainObject = (value: Json): value is Record<string, Json> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const hasId = (value: Json): value is { id: string } & Record<string, Json> =>
  isPlainObject(value) && typeof value.id === 'string';

const isIdList = (value: Json): value is Array<{ id: string } & Record<string, Json>> =>
  Array.isArray(value) && value.every(hasId);

export function sameValue(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (a === undefined || a === null) return b === undefined || b === null;
  if (b === undefined || b === null) return false;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((entry, index) => sameValue(entry, b[index]));
  }
  if (isPlainObject(a)) {
    if (!isPlainObject(b)) return false;
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) if (!sameValue(a[key], b[key])) return false;
    return true;
  }
  return false;
}

export type Prefer = 'mine' | 'theirs';

function mergeValue(base: Json, mine: Json, theirs: Json, prefer: Prefer, path: string, conflicts: string[]): Json {
  if (sameValue(mine, theirs)) return mine;
  if (sameValue(mine, base)) return theirs;
  if (sameValue(theirs, base)) return mine;

  if (isIdList(mine) && isIdList(theirs) && (base === undefined || base === null || isIdList(base))) {
    const baseById = new Map((base ?? []).map(entry => [entry.id, entry]));
    const mineById = new Map(mine.map(entry => [entry.id, entry]));
    const theirsById = new Map(theirs.map(entry => [entry.id, entry]));
    const result: Json[] = [];
    const take = (id: string) => {
      const b = baseById.get(id);
      const m = mineById.get(id);
      const t = theirsById.get(id);
      if (m && t) return mergeValue(b, m, t, prefer, `${path}/${id}`, conflicts);
      if (m && !t) {
        if (!b) return m; // Added here.
        if (sameValue(m, b)) return undefined; // Removed online.
        conflicts.push(`${path}/${id}`); // Changed here, removed online.
        return prefer === 'mine' ? m : undefined;
      }
      if (t && !m) {
        if (!b) return t; // Added online.
        if (sameValue(t, b)) return undefined; // Removed here.
        conflicts.push(`${path}/${id}`); // Removed here, changed online.
        return prefer === 'mine' ? undefined : t;
      }
      return undefined;
    };
    // Keep the order of the side that changed the order, else theirs, with
    // new items from the other side placed after the item they followed.
    const order = (list: Array<{ id: string }>) => list.map(entry => entry.id);
    const baseOrder = order(base ?? []);
    const primary = !sameValue(order(mine).filter(id => baseById.has(id)), baseOrder.filter(id => mineById.has(id)))
      ? mine : theirs;
    const secondary = primary === mine ? theirs : mine;
    const ids: string[] = order(primary);
    order(secondary).forEach((id, index, list) => {
      if (ids.includes(id)) return;
      const before = index > 0 ? ids.indexOf(list[index - 1]) : -1;
      ids.splice(before + 1, 0, id);
    });
    for (const id of ids) {
      const merged = take(id);
      if (merged !== undefined) result.push(merged);
    }
    return result;
  }

  if (isPlainObject(mine) && isPlainObject(theirs) && (base === undefined || base === null || isPlainObject(base))) {
    const baseObject = (base ?? {}) as Record<string, Json>;
    const result: Record<string, Json> = {};
    const keys = new Set([...Object.keys(theirs), ...Object.keys(mine)]);
    for (const key of keys) {
      const merged = mergeValue(baseObject[key], mine[key], theirs[key], prefer, `${path}/${key}`, conflicts);
      if (merged !== undefined) result[key] = merged;
    }
    return result;
  }

  conflicts.push(path);
  return prefer === 'mine' ? mine : theirs;
}

/**
 * Merges `mine` and `theirs` from `base`. `autoMine` lists top-level fields
 * where this device's version simply wins without counting as a conflict
 * (weather, which every device refreshes on its own).
 */
export function mergeRecords<T extends object>(
  base: T | undefined,
  mine: T,
  theirs: T,
  prefer: Prefer = 'mine',
  autoMine: string[] = [],
): { merged: T; conflicts: string[] } {
  const conflicts: string[] = [];
  const result: Record<string, Json> = {};
  const baseRecord = (base ?? {}) as Record<string, Json>;
  const mineRecord = mine as Record<string, Json>;
  const theirsRecord = theirs as Record<string, Json>;
  const keys = new Set([...Object.keys(theirsRecord), ...Object.keys(mineRecord)]);
  for (const key of keys) {
    if (autoMine.includes(key)) {
      result[key] = sameValue(mineRecord[key], baseRecord[key]) ? theirsRecord[key] : mineRecord[key];
      continue;
    }
    const merged = mergeValue(baseRecord[key], mineRecord[key], theirsRecord[key], prefer, key, conflicts);
    if (merged !== undefined) result[key] = merged;
  }
  return { merged: result as T, conflicts };
}

/** Plain words for the parts of a trip that conflicted, for a dialog. */
export function describeTripConflicts(paths: string[]) {
  const labels: Record<string, string> = {
    categories: 'the packing list',
    people: 'people',
    days: 'the itinerary',
    name: 'the name',
    startDate: 'the start date',
    tags: 'tags',
    caltopoUrl: 'the map link',
    photosUrl: 'the photos link',
    debriefDiscussions: 'debrief notes',
    debriefStravaEmbeds: 'Strava posts',
    sharedWith: 'sharing',
    completed: 'completed',
    items: 'the items',
    description: 'the description',
  };
  const parts = [...new Set(paths.map(path => labels[path.split('/')[0]] ?? path.split('/')[0]))];
  if (parts.length <= 1) return parts[0] ?? 'the same details';
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}
