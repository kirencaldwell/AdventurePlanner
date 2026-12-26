import './GearCloset.css';
import './SettingsView.css';
import { ConnectAppsPanel } from './ConnectAppsPanel';

interface SettingsViewProps {
  userEmail: string | undefined;
  onSignOut: () => void;
}

export function SettingsView({ userEmail, onSignOut }: SettingsViewProps) {
  return (
    <div className="gear-closet-container settings-view">
      <div className="gear-closet-header">
        <div className="gear-closet-title-section">
          <h1>⚙️ Settings</h1>
        </div>
      </div>

      <section className="settings-section" aria-labelledby="settings-account">
        <h2 id="settings-account">Account</h2>
        <div className="settings-row">
          <span>
            Signed in as <strong>{userEmail}</strong>
          </span>
          <button type="button" className="logout-btn" onClick={onSignOut}>Log Out</button>
        </div>
      </section>

      <section className="settings-section" aria-labelledby="settings-connect">
        <h2 id="settings-connect">Connect Claude and other apps</h2>
        <ConnectAppsPanel />
      </section>
    </div>
  );
}
