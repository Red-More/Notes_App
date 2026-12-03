import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { primeSafeAreaInsets } from './system/safeArea'

// Mobile shell: native drag (images, links, selected text) is browser
// behaviour that makes the fixed layout feel movable. Editing controls keep
// their own pointer gestures, so suppressing the default drag is safe.
document.addEventListener('dragstart', (event) => event.preventDefault())

/** Keep the web launch screen up briefly even on a warm WebView paint. */
const BOOT_SPLASH_MIN_MS = 120
/** Must match the opacity transition in index.html. */
const BOOT_SPLASH_FADE_MS = 240
const bootStartedAt = performance.now()

/** Crossfade the launch screen into the first app frame. */
function dismissBootSplash(): void {
  const splash = document.getElementById('boot-splash')
  if (!splash) return
  const elapsed = performance.now() - bootStartedAt
  window.setTimeout(() => {
    splash.classList.add('is-leaving')
    window.setTimeout(() => splash.remove(), BOOT_SPLASH_FADE_MS + 60)
  }, Math.max(0, BOOT_SPLASH_MIN_MS - elapsed))
}

// Android learns the status/navigation bar heights from the native bridge.
// Apply them before the first render: doing it from a mount effect painted the
// shell once at 0px insets and then shifted the whole page. Resolves at once
// outside the Android shell.
void primeSafeAreaInsets().finally(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
      {/* Overlays portal here so they escape the pager's stacking context and
          always paint above the tabbar. */}
      <div id="overlay-layer" className="overlay-layer" />
    </StrictMode>,
  )
  // Two frames after the commit: the app is already painted behind the splash,
  // so the fade reveals real content instead of an empty background.
  requestAnimationFrame(() => requestAnimationFrame(dismissBootSplash))
})
