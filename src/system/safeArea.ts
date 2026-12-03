/**
 * Android system-bar insets bridge.
 *
 * An edge-to-edge WebView neither shrinks its viewport for the system bars nor
 * reports `env(safe-area-inset-*)`, so the top content would sit under the
 * status bar / notch and the bottom navigation bar / gesture handle would
 * cover the tab bar. The Rust command `safe_area_insets` reads `WindowInsets`
 * natively (top statusBars + bottom navigationBars/systemGestures + IME); this
 * module turns the physical pixels into CSS px and publishes them as
 * `--safe-top-native` / `--safe-bottom-native`, which the CSS tokens merge
 * with `env()`.
 *
 * The value is polled rather than pushed: observing inset changes from Rust
 * would need a Java `WindowInsets` callback object. Viewport/visibility
 * changes re-query immediately and a low-frequency timer covers the rest
 * (navigation bar hidden or shown in immersive mode, 3-button ↔ gesture
 * switch, rotation, split screen). Non-Android builds answer `null`, so the
 * tokens keep their `0px` defaults and the desktop layout is untouched.
 */

import { invoke } from '@tauri-apps/api/core'

const SAFE_TOP_NATIVE = '--safe-top-native'
const SAFE_BOTTOM_NATIVE = '--safe-bottom-native'
/** Enough to follow a system change without touching the DOM when it doesn't. */
const POLL_MS = 1000
/** First-paint read: long enough to outlast the startup database work. */
const PRIME_TIMEOUT_MS = 10000

type NativeInsets = { top: number; bottom: number; ime: number }

/** Native physical pixels -> CSS px; unusable values mean "no inset". */
export function insetCssPx(px: unknown, devicePixelRatio: number): number {
  if (typeof px !== 'number' || !Number.isFinite(px) || px <= 0) return 0
  const ratio = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1
  return Math.round(px / ratio)
}

/** The native command only answers in the Android shell. */
function isAndroidShell(): boolean {
  return (
    typeof window !== 'undefined' &&
    '__TAURI_INTERNALS__' in window &&
    typeof navigator !== 'undefined' &&
    /android/i.test(navigator.userAgent)
  )
}

/** Publish one native inset as a CSS px token. */
function setInsetToken(token: string, physicalPx: unknown): void {
  const cssPx = insetCssPx(physicalPx, window.devicePixelRatio)
  document.documentElement.style.setProperty(token, `${cssPx}px`)
}

/**
 * Read the native insets once *before* the first render. `#root` pads itself
 * from these tokens, so filling them from a mount effect lays the first frame
 * out at 0px and then shifts the whole shell down when the IPC answers — the
 * one-time launch jitter. `main.tsx` awaits this before mounting React, so the
 * first painted frame is already correct; the poll in `installSafeAreaInsets`
 * keeps the tokens in sync afterwards.
 */
export async function primeSafeAreaInsets(): Promise<void> {
  if (!isAndroidShell()) return
  try {
    // The native side queues the read behind startup database work, so give the
    // first read a longer cap than the 800ms poll timeout.
    const insets = await invoke<NativeInsets | null>('safe_area_insets', {
      timeoutMs: PRIME_TIMEOUT_MS,
    })
    if (!insets) return
    setInsetToken(SAFE_TOP_NATIVE, insets.top)
    setInsetToken(SAFE_BOTTOM_NATIVE, insets.bottom)
  } catch {
    // Browser preview or a build without the command: keep the 0px defaults.
  }
}

export function installSafeAreaInsets(): () => void {
  const root = document.documentElement
  let appliedTop = -1
  let appliedBottom = -1
  let disposed = false
  let inFlight = false
  let reported = false

  const applyTop = (px: unknown) => {
    const cssPx = insetCssPx(px, window.devicePixelRatio)
    if (cssPx === appliedTop) return
    appliedTop = cssPx
    root.style.setProperty(SAFE_TOP_NATIVE, `${cssPx}px`)
  }

  const applyBottom = (px: unknown) => {
    const cssPx = insetCssPx(px, window.devicePixelRatio)
    if (cssPx === appliedBottom) return
    appliedBottom = cssPx
    root.style.setProperty(SAFE_BOTTOM_NATIVE, `${cssPx}px`)
  }

  const refresh = async () => {
    if (disposed || inFlight || document.hidden) return
    inFlight = true
    try {
      const insets = await invoke<NativeInsets | null>('safe_area_insets')
      // `null` means the native side cannot measure yet: keep the last value
      // instead of collapsing content onto the system bars.
      if (insets) {
        applyTop(insets.top)
        applyBottom(insets.bottom)
        // One-shot diagnostic so we can confirm the JNI bridge is alive;
        // WebView console shows up in `adb logcat Chrome:V`.
        if (appliedTop >= 0 && appliedBottom >= 0 && !reported) {
          reported = true
          console.info(
            `[safe-area] native bridge alive — top=${appliedTop}px bottom=${appliedBottom}px`,
          )
        }
      } else if (!reported) {
        reported = true
        console.warn('[safe-area] native bridge answered null (not ready yet?)')
      }
    } catch (error) {
      // Browser preview, or the command is missing: the layout stays as it is.
      // Report once, so a broken bridge shows up instead of being swallowed.
      if (!reported) {
        reported = true
        console.warn('[safe-area] insets unavailable:', error)
      }
    } finally {
      inFlight = false
    }
  }

  const timer = window.setInterval(refresh, POLL_MS)
  window.addEventListener('resize', refresh)
  window.addEventListener('orientationchange', refresh)
  document.addEventListener('visibilitychange', refresh)
  void refresh()

  return () => {
    disposed = true
    window.clearInterval(timer)
    window.removeEventListener('resize', refresh)
    window.removeEventListener('orientationchange', refresh)
    document.removeEventListener('visibilitychange', refresh)
    root.style.removeProperty(SAFE_TOP_NATIVE)
    root.style.removeProperty(SAFE_BOTTOM_NATIVE)
    appliedTop = -1
    appliedBottom = -1
  }
}
