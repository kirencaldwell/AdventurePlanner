import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { DialogHost } from './DialogHost.tsx'
import { SyncStatusPill } from './SyncStatusPill.tsx'

console.log('AdventurePlanner initialized with Google Social Login');

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    <DialogHost />
    <SyncStatusPill />
  </StrictMode>,
)

// The service worker keeps the app's files on the device so it opens offline.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(error => {
      console.warn('Service worker registration failed:', error)
    })
  })
}
