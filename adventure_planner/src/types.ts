export type StatusId = 'fully-packed' | 'set-aside' | 'not-packed' | 'not-bringing' | 'in-car' | 'needs-charging' | 'need-to-buy' | string;

export interface Status {
  id: StatusId;
  label: string;
  color: string;
}

export interface Person {
  id: string;
  name: string;
  userId?: string;
}

export interface GearClosetItem {
  id: string;
  userId?: string;
  name: string;
  description?: string;
  weight?: number | string;
  weightUnit?: 'oz' | 'g' | 'lb' | 'kg' | string;
  category?: string;
  lastModified?: number;
}

// Extra details the add-item sheet can set when an item is created
export interface NewItemOptions {
  personId?: string;
  statusId?: StatusId;
  gearItem?: GearClosetItem;
}

export interface Item {
  id: string;
  name: string;
  description?: string;
  weight?: number | string;
  weightUnit?: 'oz' | 'g' | 'lb' | 'kg' | string;
  gearClosetItemId?: string;
  personStatuses: Record<string, StatusId>; // personId -> statusId
  isGroupGear?: boolean;
  broughtByPersonId?: string;
  carriedByPersonId?: string;
  forPersonIds?: string[];
  quantity?: number;
  personQuantities?: Record<string, number>; // personId -> quantity
  personCarriedBy?: Record<string, string>; // personId -> carrierPersonId (who physically carries this item for that person)
  personGearItems?: Record<string, {
    name: string;
    description?: string;
    weight?: number | string;
    weightUnit?: 'oz' | 'g' | 'lb' | 'kg' | string;
    gearClosetItemId?: string;
    weightType?: 'base' | 'worn' | 'food';
  }>; // personId -> individual gear details
  /** What this item is packed in, for everyone: another item on the trip, or a named place like "Sam's car". */
  packedIn?: PackedIn;
  /** One person's own choice, overriding packedIn for them. null = not in anything for them. */
  personPackedIn?: Record<string, PackedIn | null>;
}

/** Where an item is packed: inside another packing item (any list), or at a place the trip names. */
export interface PackedIn {
  itemId?: string;
  place?: string;
}


export interface Category {
  id: string;
  name: string;
  items: Item[];
  isPermanent?: boolean;
}

export interface TripActivity {
  id: string;
  type: 'hiking' | 'ski-touring' | 'custom' | string;
  description: string;
  importance: 'mandatory' | 'optional';
  miles: string;
  elevationGain: string;
  elevationLost: string;
}

export interface TripDay {
  id: string;
  location: string;
  description?: string;
  notes?: string;
  weatherLinks?: string;
  activities?: TripActivity[];
}

import type { WeatherRow } from './weatherUtils';

export interface Trip {
  id: string;
  name: string;
  people: Person[];
  categories: Category[];
  tags?: string[];
  isTemplate?: boolean;
  completed?: boolean;
  isPublic?: boolean; // anyone with the link can edit
  startDate?: string;
  days?: TripDay[];
  caltopoUrl?: string;
  photosUrl?: string;
  weatherStatus?: 'Good' | 'Mild' | 'Bad' | 'Pending' | 'Too Far in the Future';
  weatherData?: Record<number, WeatherRow>; // dayIndex -> WeatherRow
  lastWeatherUpdate?: number; // timestamp
  debriefDiscussions?: string[];
  debriefStravaEmbeds?: string[];
  userId?: string;
  sharedWith?: string[];
  lastModified: number;
}

export interface ChecklistItem {
  id: string;
  text: string;
  /** Ticked on the Checklists page itself. Trips keep their own ticks. */
  checked?: boolean;
  /** A phase heading ("Before driving"), not a step. Items below it are in that phase. */
  heading?: boolean;
  /** Who does it: names or roles ("Kiren", "Adult 1", "Everyone"), matched to each trip's people. */
  assignees?: string[];
  /** With several people: "each" (default) checks it per person, "any" once for the group. */
  mode?: 'each' | 'any';
}

// A reusable checklist from the Checklists page. Trips link to it and keep
// their own check marks (TripChecklist).
export interface Checklist {
  id: string;
  userId: string;
  name: string;
  description?: string;
  items: ChecklistItem[];
  lastModified: number;
}

export interface TripChecklist {
  checklist: Checklist;
  checkedItemIds: string[];
  /** This trip's own choice of people for an item: item id -> person ids. */
  assignments?: Record<string, string[]>;
  /** Who plays each role on this trip: role (lower case) -> person id. */
  roles?: Record<string, string>;
}
