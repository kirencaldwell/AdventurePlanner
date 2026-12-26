import { useEffect, useState } from 'react';
import './ShareModal.css';
import { supabase } from './supabaseClient';
import { confirmDialog } from './dialogs';

interface GearAccessModalProps {
  onClose: () => void;
}

interface KeyInfo {
  created_at: string;
  last_used_at: string | null;
  can_write?: boolean;
}

const formatDate = (value: string) => new Date(value).toLocaleString();

export function GearAccessModal({ onClose }: GearAccessModalProps) {
  const [keyInfo, setKeyInfo] = useState<KeyInfo | null>(null);
  const [newKey, setNewKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [allowEdits, setAllowEdits] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      let { data, error: loadError } = await supabase
        .from('gear_access_tokens')
        .select('created_at, last_used_at, can_write')
        .maybeSingle();
      if (loadError) {
        // Before the read/write migration runs there is no can_write column.
        ({ data, error: loadError } = await supabase
          .from('gear_access_tokens')
          .select('created_at, last_used_at')
          .maybeSingle());
      }
      if (cancelled) return;
      if (loadError) {
        console.error('Failed to load gear access key:', loadError);
        setError('Could not check for an existing key. If this keeps happening, the gear access migration may not have been run yet.');
      } else {
        setKeyInfo(data as KeyInfo | null);
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const createKey = async () => {
    if (keyInfo) {
      const ok = await confirmDialog({
        title: 'Replace your access key?',
        message: 'Anything using the current link will stop working until you give it the new one.',
        confirmLabel: 'Replace key',
        danger: true,
      });
      if (!ok) return;
    }
    setError(null);
    setLoading(true);
    const { data, error: createError } = await supabase.rpc('create_gear_access_token', { p_can_write: allowEdits });
    setLoading(false);
    if (createError || typeof data !== 'string') {
      console.error('Failed to create gear access key:', createError);
      setError(allowEdits
        ? 'Could not create a key. If this keeps happening, the read/write migration may not have been run yet.'
        : 'Could not create a key. Try again shortly.');
      return;
    }
    setNewKey(data);
    setKeyInfo({ created_at: new Date().toISOString(), last_used_at: null, can_write: allowEdits });
  };

  const revokeKey = async () => {
    const ok = await confirmDialog({
      title: 'Turn off gear access?',
      message: 'Connectors and links using your key will stop working right away.',
      confirmLabel: 'Turn off',
      danger: true,
    });
    if (!ok) return;
    setError(null);
    setLoading(true);
    const { error: revokeError } = await supabase.rpc('revoke_gear_access_token');
    setLoading(false);
    if (revokeError) {
      console.error('Failed to revoke gear access key:', revokeError);
      setError('Could not turn off access. Try again shortly.');
      return;
    }
    setKeyInfo(null);
    setNewKey(null);
  };

  const copy = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
      setTimeout(() => setCopied(null), 2500);
    } catch {
      setError('Could not copy automatically. Select the text and copy it instead.');
    }
  };

  const origin = window.location.origin;
  const links = newKey
    ? [
        { label: 'Claude connector URL', value: `${origin}/api/mcp?key=${newKey}` },
        { label: 'JSON link', value: `${origin}/api/gear?key=${newKey}` },
      ]
    : [];

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>Connect other apps</h2>
          <button className="close-btn" onClick={onClose} aria-label="Close">×</button>
        </div>

        <div className="invite-link-section">
          <p>
            Give Claude (or any other app) access to your gear closet, your trips (including trips shared
            with you), itineraries and packing lists. Without edits it can only read them. With edits it can
            also add and change gear, trips, itinerary days and packing items, and set packing statuses.
            It never sees or changes who a trip is shared with.
          </p>

          {newKey ? (
            <>
              <p className="link-sharing-warning" role="note">
                ⚠️ Copy these now. The key is only shown once. Anyone with these links can
                {keyInfo?.can_write ? ' read and change' : ' read'} your gear and trips, so treat them like a password.
              </p>
              {links.map((link) => (
                <div key={link.label} style={{ marginBottom: '0.75rem' }}>
                  <h3>{link.label}</h3>
                  <div className="trip-link-box">
                    <input
                      type="text"
                      readOnly
                      value={link.value}
                      className="trip-link-input"
                      onClick={(e) => (e.target as HTMLInputElement).select()}
                    />
                    <button type="button" className="copy-link-btn" onClick={() => copy(link.label, link.value)}>
                      {copied === link.label ? '✓ Copied' : '📋 Copy'}
                    </button>
                  </div>
                </div>
              ))}
              <p>
                In Claude, go to Settings → Connectors → Add custom connector and paste the connector URL.
              </p>
            </>
          ) : loading ? (
            <p>Loading…</p>
          ) : keyInfo ? (
            <p>
              Access is on ({keyInfo.can_write ? 'read and edit' : 'read-only'}). Key created {formatDate(keyInfo.created_at)}
              {keyInfo.last_used_at ? `, last used ${formatDate(keyInfo.last_used_at)}` : ', not used yet'}.
              If you've lost the link, create a new key.
            </p>
          ) : (
            <p>Access is off. Create a key to get a connector URL.</p>
          )}

          {error && <p className="share-error">{error}</p>}

          <label style={{ display: 'flex', gap: '0.5rem', alignItems: 'flex-start', marginTop: '0.75rem' }}>
            <input
              type="checkbox"
              checked={allowEdits}
              onChange={(e) => setAllowEdits(e.target.checked)}
              disabled={loading}
            />
            <span>
              Allow edits to gear, trips and packing lists. Applies to the key you create next; an existing
              key keeps its access until you replace it.
            </span>
          </label>

          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginTop: '0.75rem' }}>
            <button type="button" className="copy-link-btn" onClick={createKey} disabled={loading}>
              {keyInfo ? 'Create new key' : 'Create key'}
            </button>
            {keyInfo && (
              <button type="button" className="unshare-btn" onClick={revokeKey} disabled={loading}>
                Turn off access
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
