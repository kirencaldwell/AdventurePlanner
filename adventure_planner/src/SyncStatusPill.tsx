import { useEffect, useState } from 'react';
import { usePendingCount, useOnline } from './syncStatus';
import './SyncStatusPill.css';

/**
 * A small pill in the corner while offline or while edits are waiting to be
 * sent, so it's clear the app keeps working and changes aren't lost.
 */
export function SyncStatusPill() {
  const online = useOnline();
  const pending = usePendingCount();
  // Show "Synced" briefly after the last change is sent.
  const [justSynced, setJustSynced] = useState(false);
  const [hadPending, setHadPending] = useState(false);
  if (pending > 0 && !hadPending) setHadPending(true);
  if (pending === 0 && hadPending && online) {
    setHadPending(false);
    setJustSynced(true);
  }
  useEffect(() => {
    if (!justSynced) return;
    const id = setTimeout(() => setJustSynced(false), 2500);
    return () => clearTimeout(id);
  }, [justSynced]);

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
  } else if (justSynced) {
    text = 'All changes synced';
    tone = 'synced';
  }
  if (!text) return null;
  return (
    <div className={`sync-status-pill ${tone}`} role="status" aria-live="polite" title={title}>
      <span className="sync-status-dot" aria-hidden="true" />
      {text}
    </div>
  );
}
