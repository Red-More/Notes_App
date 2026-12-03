import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { primeSafeAreaInsets } from './system/safeArea'

// Mobile shell: native drag (images, links, selected text) is browser
// behaviour that makes the fixed layout feel movable. Editing controls keep
// their own pointer gestures, so suppressing the default drag is safe.
document.addEventListener('dragstart', (event) => event.preventDefault())

/** Footer and loading bar appear after the icon entrance (matches index.html). */
const BOOT_FOOTER_DELAY_MS = 470
/** Keep the loading bar on screen for at least this long. */
const BOOT_BAR_MIN_MS = 1100
/** Must match the opacity transition in index.html. */
const BOOT_SPLASH_FADE_MS = 280
/** Never keep the launch screen forever if the app fails to commit. */
const BOOT_SPLASH_COMMIT_TIMEOUT_MS = 1500
const bootStartedAt = performance.now()

/** Wait for two paints so the app frame behind the splash is already drawn. */
function afterPaint(callback: () => void): void {
  requestAnimationFrame(() => requestAnimationFrame(callback))
}

/** Fade the launch screen once React has committed the first app content. */
function dismissBootSplash(): void {
  const splash = document.getElementById('boot-splash')
  if (!splash) return
  // The bar starts after the icon entrance; hold the splash until it has been
  // visible for the requested minimum, then cross-fade into the app.
  const fadeAt = bootStartedAt + BOOT_FOOTER_DELAY_MS + BOOT_BAR_MIN_MS
  window.setTimeout(() => {
    splash.classList.add('is-leaving')
    window.setTimeout(() => splash.remove(), BOOT_SPLASH_FADE_MS + 60)
  }, Math.max(0, fadeAt - performance.now()))
}

/**
 * React commits asynchronously, so waiting a fixed number of frames can reveal
 * the raw page background for a moment. Wait for real app content instead
 * (the portal layer alone does not count), with a timeout as a safety valve.
 */
function whenAppCommitted(callback: () => void): void {
  const root = document.getElementById('root')
  if (!root) {
    afterPaint(callback)
    return
  }
  const hasContent = () =>
    Array.from(root.children).some((child) => child.id !== 'overlay-layer')
  if (hasContent()) {
    afterPaint(callback)
    return
  }

  let settled = false
  const finish = () => {
    if (settled) return
    settled = true
    observer.disconnect()
    afterPaint(callback)
  }
  const observer = new MutationObserver(() => {
    if (hasContent()) finish()
  })
  observer.observe(root, { childList: true })
  window.setTimeout(finish, BOOT_SPLASH_COMMIT_TIMEOUT_MS)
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
  // Fade only after the app content is committed and painted, so the splash
  // never uncovers an empty background (that read as a cold-start flicker).
  whenAppCommitted(dismissBootSplash)
})
