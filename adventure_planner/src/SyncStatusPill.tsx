import { offlineActions, setOfflinePrompt, useOfflineState } from './offlineMode';
import { usePendingCount, useOnline } from './syncStatus';
import './SyncStatusPill.css';

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/**
 * Bottom-left status for offline mode: a pill while offline mode is on (with
 * "Set to online"), a card asking to go back online once the connection
 * returns or something changed online, and a pill when the connection drops
 * in normal online mode (with "Set for offline"). Hidden the rest of the
 * time (no "Saved" indicator).
 */
export function SyncStatusPill() {
  const online = useOnline();
  const unsaved = usePendingCount();
  const { userId, changes, prompt, busy } = useOfflineState();

  if (busy) {
    return (
      <div className="sync-status-pill syncing" role="status" aria-live="polite">
        <span className="sync-status-dot" aria-hidden="true" />
        {busy === 'saving' ? 'Saving a copy for offline…' : 'Sending your offline changes…'}
      </div>
    );
  }

  if (userId && prompt) {
    const sendPart = changes > 0 ? ` and send your ${plural(changes, 'change')}` : '';
    return (
      <div className="sync-status-card" role="dialog" aria-live="polite" aria-label="Set to online?">
        <strong>{prompt === 'back-online' ? "You're back online" : 'Something changed online'}</strong>
        <p>
          {prompt === 'back-online'
            ? `Set to online to get changes made elsewhere${sendPart}.`
            : `Since you set for offline, a trip or checklist was changed on another device, by someone you share with, or by Claude. Set to online to get it${sendPart}.`}
        </p>
        <div className="sync-status-card-actions">
          <button type="button" className="sync-status-primary" onClick={() => void offlineActions.setToOnline()}>
            Set to online
          </button>
          <button type="button" className="sync-status-secondary" onClick={() => setOfflinePrompt(null)}>
            Stay offline
          </button>
        </div>
        {changes > 0 && (
          <button type="button" className="sync-status-discard" onClick={() => void offlineActions.discardOfflineChanges()}>
            Discard my offline changes
          </button>
        )}
      </div>
    );
  }

  if (userId) {
    return (
      <div className="sync-status-pill offline-mode" role="status" aria-live="polite" title="Changes stay on this device until you set to online.">
        <span className="sync-status-dot" aria-hidden="true" />
        <span>Offline mode{changes > 0 ? ` · ${plural(changes, 'change')}` : ''}</span>
        <button type="button" className="sync-status-pill-button" onClick={() => void offlineActions.setToOnline()}>
          Set to online
        </button>
      </div>
    );
  }

  if (!online || unsaved > 0) {
    return (
      <div className="sync-status-pill offline" role="status" aria-live="polite" title="Changes are sent when the connection comes back, as long as the app stays open.">
        <span className="sync-status-dot" aria-hidden="true" />
        <span>No connection{unsaved > 0 ? ` · ${plural(unsaved, 'change')} not saved yet` : ''}</span>
        <button type="button" className="sync-status-pill-button" onClick={() => void offlineActions.setForOffline()}>
          Set for offline
        </button>
      </div>
    );
  }
  return null;
}
