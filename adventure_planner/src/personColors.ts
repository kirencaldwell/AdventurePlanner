import type { CSSProperties } from 'react';
import type { Person } from './types';

// Soft background tints, one per packer. A person's color comes from their
// place in the trip's people list, so it is the same on every packing list
// (and on the Not packed tab) and no two people on a trip share one until
// there are more people than colors.
export const PERSON_COLORS = [
  { name: 'blue', bg: '#eaf2ff', line: '#c7dbff', solid: '#2563eb' },
  { name: 'green', bg: '#e9f8ee', line: '#bfe9cc', solid: '#16a34a' },
  { name: 'amber', bg: '#fdf3dc', line: '#f6dc9c', solid: '#b45309' },
  { name: 'pink', bg: '#fcebf4', line: '#f5c6de', solid: '#db2777' },
  { name: 'violet', bg: '#f1edff', line: '#d8ccfd', solid: '#7c3aed' },
  { name: 'teal', bg: '#e4f7f4', line: '#b4e7df', solid: '#0f766e' },
  { name: 'orange', bg: '#fff0e3', line: '#fdd3ae', solid: '#c2410c' },
  { name: 'slate', bg: '#eef1f5', line: '#d3dae3', solid: '#475569' },
] as const;

export type PersonColor = (typeof PERSON_COLORS)[number];

export function personColor(people: Person[], personId: string | undefined): PersonColor {
  const index = people.findIndex(p => p.id === personId);
  return PERSON_COLORS[(index < 0 ? 0 : index) % PERSON_COLORS.length];
}

// CSS variables the packing styles read (--person-bg, --person-line, --person-solid)
export function personColorStyle(people: Person[], personId: string | undefined): CSSProperties {
  const c = personColor(people, personId);
  return { '--person-bg': c.bg, '--person-line': c.line, '--person-solid': c.solid } as CSSProperties;
}
