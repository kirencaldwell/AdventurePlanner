import { useEffect, useRef, useState } from 'react';
import type { ChecklistItem } from './types';

/** Picks who does a step on a reusable checklist: names, roles or Everyone. */
export function ChecklistAssigneePicker({
  item,
  suggestions,
  onSave,
  onClose,
}: {
  item: ChecklistItem;
  /** Names of people on linked trips and roles already used. */
  suggestions: string[];
  onSave: (assignees: string[], mode: 'each' | 'any') => void;
  onClose: () => void;
}) {
  const [chosen, setChosen] = useState<string[]>(item.assignees ?? []);
  const [mode, setMode] = useState<'each' | 'any'>(item.mode === 'any' ? 'any' : 'each');
  const [newName, setNewName] = useState('');
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    dialogRef.current?.querySelector<HTMLElement>('input, button')?.focus();
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const has = (name: string) => chosen.some(entry => entry.toLowerCase() === name.toLowerCase());
  const toggle = (name: string) =>
    setChosen(current => has(name) ? current.filter(entry => entry.toLowerCase() !== name.toLowerCase()) : [...current, name]);
  const everyone = has('Everyone');
  const options = ['Everyone', ...suggestions, ...chosen.filter(name => name.toLowerCase() !== 'everyone' && !suggestions.some(s => s.toLowerCase() === name.toLowerCase()))];
  const several = everyone || chosen.length > 1;

  const addNew = () => {
    const name = newName.trim().slice(0, 100);
    if (!name) return;
    if (!has(name)) setChosen(current => [...current, name]);
    setNewName('');
  };

  return (
    <div className="app-dialog-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div ref={dialogRef} className="app-dialog assignee-picker" role="dialog" aria-modal="true" aria-labelledby="assignee-picker-title">
        <h2 id="assignee-picker-title">Who does this?</h2>
        <p className="app-dialog-message assignee-picker-item">{item.text || 'Untitled item'}</p>
        <div className="assignee-chips" role="group" aria-label="People and roles">
          {options.map(name => (
            <button
              key={name.toLowerCase()}
              type="button"
              className={`assignee-chip ${has(name) ? 'selected' : ''}`}
              aria-pressed={has(name)}
              onClick={() => toggle(name)}
            >{name}</button>
          ))}
        </div>
        <form className="assignee-add" onSubmit={event => { event.preventDefault(); addNew(); }}>
          <input
            value={newName}
            onChange={event => setNewName(event.target.value)}
            placeholder="Add a name or role, e.g. Adult 1"
            aria-label="Add a name or role"
            enterKeyHint="done"
          />
          <button type="submit" className="app-dialog-cancel" disabled={!newName.trim()}>Add</button>
        </form>
        <p className="checklists-muted assignee-picker-help">
          A name matches the person with that name on each trip. A role like “Adult 1” is filled in once per trip, on its Checklists tab.
        </p>
        {several && (
          <fieldset className="assignee-mode">
            <legend>With several people</legend>
            <label>
              <input type="radio" name="assignee-mode" checked={mode === 'each'} onChange={() => setMode('each')} />
              <span><strong>Each person</strong> checks it off (like brushing teeth)</span>
            </label>
            <label>
              <input type="radio" name="assignee-mode" checked={mode === 'any'} onChange={() => setMode('any')} />
              <span><strong>Any one</strong> of them checks it off for the group</span>
            </label>
          </fieldset>
        )}
        <div className="app-dialog-actions">
          <button type="button" className="app-dialog-cancel" onClick={onClose}>Cancel</button>
          <button type="button" className="app-dialog-confirm" onClick={() => {
            const typed = newName.trim().slice(0, 100);
            onSave(typed && !has(typed) ? [...chosen, typed] : chosen, mode);
          }}>Save</button>
        </div>
      </div>
    </div>
  );
}
