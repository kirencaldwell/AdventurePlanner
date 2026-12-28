import { usePendingCount, useOnline } from './syncStatus';
import './SyncStatusPill.css';

/**
 * A small pill in the corner only while offline or while edits made offline
 * are waiting to be sent, so it's clear the app keeps working and changes
 * aren't lost. Hidden the rest of the time (no "Saved" indicator).
 */
export function SyncStatusPill() {
  const online = useOnline();
  const pending = usePendingCount();

  const changes = `${pending} ${pending === 1 ? 'change' : 'changes'}`;
  let text: string | null = null;
  let title = '';
  let tone = 'offline';
  if (!online) {
    text = pending > 0 ? `Offline · ${changes} saved on this device` : 'Offline';
    title = 'You can keep using the app. Changes are saved on this device and sent when you reconnect.';
  } else if (pending > 0) {
    text = `Syncing ${changes}…`;
    tone = 'syncing';
    title = 'Sending changes made offline.';
  }
  if (!text) return null;
  return (
    <div className={`sync-status-pill ${tone}`} role="status" aria-live="polite" title={title}>
      <span className="sync-status-dot" aria-hidden="true" />
      {text}
    </div>
  );
}
