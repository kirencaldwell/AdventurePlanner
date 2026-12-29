import { Component, type ReactNode } from 'react';

/** Removes the saved app files (not trip data) and loads the app fresh. */
async function resetAppFiles() {
  try {
    const registrations = await navigator.serviceWorker?.getRegistrations?.() ?? [];
    await Promise.all(registrations.map(registration => registration.unregister()));
    const keys = await caches?.keys?.() ?? [];
    await Promise.all(keys.filter(key => key.startsWith('adventure-planner-app-')).map(key => caches.delete(key)));
  } catch {
    // Reload anyway.
  }
  window.location.reload();
}

/**
 * Shows what went wrong instead of a blank page when the app crashes, with
 * a way to reload. Trip data and unsynced changes on the device are kept.
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error('App crashed:', error);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="app-crash" role="alert">
        <h1>Something went wrong</h1>
        <p>Adventure Planner hit an error. Your trips and any unsynced changes are still saved on this device.</p>
        <div className="app-crash-actions">
          <button type="button" onClick={() => window.location.reload()}>Reload</button>
          <button type="button" className="secondary" onClick={() => void resetAppFiles()}>Reset app files and reload</button>
        </div>
        <details>
          <summary>Error details</summary>
          <pre>{String(error.stack || error.message || error)}</pre>
        </details>
      </div>
    );
  }
}
