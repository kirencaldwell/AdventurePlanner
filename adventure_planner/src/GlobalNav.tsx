import type { AppView } from './tripUtils';

interface GlobalNavProps {
  view: AppView;
  isAccessDenied: boolean;
  userEmail: string | undefined;
  onOpenDashboard: () => void;
  onOpenGearCloset: () => void;
  onOpenTemplates: () => void;
  onOpenChecklists: () => void;
  onOpenSettings: () => void;
  onOpenHelp: () => void;
  onSignOut: () => void;
  /** True while offline mode is on ("Set for offline"). */
  offlineMode: boolean;
  onToggleOffline: () => void;
}

export function GlobalNav({
  view,
  isAccessDenied,
  userEmail,
  onOpenDashboard,
  onOpenGearCloset,
  onOpenTemplates,
  onOpenChecklists,
  onOpenSettings,
  onOpenHelp,
  onSignOut,
  offlineMode,
  onToggleOffline,
}: GlobalNavProps) {
  return (
    <nav className="global-app-nav">
      <div className="nav-brand" onClick={onOpenDashboard}>
        <span className="brand-logo">🏔️</span>
        <span className="brand-name">Adventure Planner</span>
      </div>
      <div className="nav-links">
        <button
          type="button"
          className={`nav-link-btn ${view === 'dashboard' && !isAccessDenied ? 'active' : ''}`}
          onClick={onOpenDashboard}
        >
          <span className="nav-link-emoji" aria-hidden="true">🗺️</span>Trips
        </button>
        <button
          type="button"
          className={`nav-link-btn ${view === 'gear-closet' ? 'active' : ''}`}
          onClick={onOpenGearCloset}
        >
          <span className="nav-link-emoji" aria-hidden="true">📦</span>Gear Closet
        </button>
        <button
          type="button"
          className={`nav-link-btn ${view === 'templates' ? 'active' : ''}`}
          onClick={onOpenTemplates}
        >
          <span className="nav-link-emoji" aria-hidden="true">📋</span>Templates
        </button>
        <button
          type="button"
          className={`nav-link-btn ${view === 'checklists' ? 'active' : ''}`}
          onClick={onOpenChecklists}
        >
          <span className="nav-link-emoji" aria-hidden="true">✅</span>Checklists
        </button>
      </div>
      <div className="nav-user-section">
        <span className="user-email-text" title={userEmail || ''}>
          <span className="logged-in-label">Logged in as: </span>
          <strong className="user-email-strong">{userEmail}</strong>
        </span>
        <button
          type="button"
          className={`nav-link-btn nav-settings-btn nav-offline-btn ${offlineMode ? 'active offline-on' : ''}`}
          onClick={onToggleOffline}
          aria-pressed={offlineMode}
          aria-label={offlineMode ? 'Offline mode is on. Set to online' : 'Set for offline'}
          title={offlineMode ? 'Offline mode is on. Tap to set to online.' : 'Set for offline: save a copy on this device to use with no signal'}
        >
          📴<span className="nav-settings-label">{offlineMode ? 'Set to online' : 'Set for offline'}</span>
        </button>
        <button
          type="button"
          className={`nav-link-btn nav-settings-btn ${view === 'help' ? 'active' : ''}`}
          onClick={onOpenHelp}
          aria-label="Help"
          title="Help"
        >
          ❓<span className="nav-settings-label">Help</span>
        </button>
        <button
          type="button"
          className={`nav-link-btn nav-settings-btn ${view === 'settings' ? 'active' : ''}`}
          onClick={onOpenSettings}
          aria-label="Settings"
          title="Settings"
        >
          ⚙️<span className="nav-settings-label">Settings</span>
        </button>
        <button onClick={onSignOut} className="logout-btn">Log Out</button>
      </div>
    </nav>
  );
}
