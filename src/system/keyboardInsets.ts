/**
 * Android soft-keyboard inset bridge.
 *
 * An edge-to-edge WebView keeps both viewports when the IME appears (older
 * Android WebViews do not resize for the keyboard at all), so nothing on the
 * page learns that the bottom of the screen is occupied. The Rust command
 * `safe_area_insets` also reports the IME height; this module turns that into
 * the `notes-keyboard-inset` event plus the cached `window.__notesKbInsetPx`
 * global — the same contract `system/keyboard.ts` and the note editor already
 * listen for. It used to be pushed from a Kotlin listener in MainActivity;
 * Rust cannot receive inset callbacks without a Java callback object, so the
 * value is read on a schedule instead.
 *
 * The schedule is deliberately lazy: it only runs while an editable has focus
 * or while a keyboard is actually reported. With no keyboard in play there are
 * zero IPC calls, so desktop and iOS never touch the bridge. The rising
 * keyboard is caught by the focus window, and a keyboard dismissed without
 * blurring (the system back button) is caught because a non-zero value keeps
 * the fast rate until it drops to zero.
 */

import { invoke } from '@tauri-apps/api/core'

/** Poll rate while the keyboard is expected to change. */
const FAST_MS = 120
/** How long after an edit field gains focus the keyboard is still expected. */
const FOCUS_WINDOW_MS = 1600
const EVENT_NAME = 'notes-keyboard-inset'

type NativeInsets = { bottom: number; ime: number }

/**
 * Default reader. The command only answers in the Android shell; elsewhere the
 * promise resolves `null` without IPC, so focus events on desktop/iOS cost
 * nothing (browser preview included).
 */
function readNativeInsets(): Promise<NativeInsets | null> {
  const android =
    typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window && /android/i.test(navigator.userAgent)
  return android ? invoke<NativeInsets | null>('safe_area_insets') : Promise.resolve(null)
}

/** Editable targets, including ProseMirror's contenteditable surface. */
export function isEditableTarget(target: unknown): boolean {
  if (!(target instanceof Element)) return false
  if (target.closest('input, textarea, select')) return true
  return target.closest('[contenteditable=""], [contenteditable="true"]') !== null
}

/**
 * Start the bridge. Returns the teardown.
 *
 * `read` is injectable so the scheduling can be tested without Tauri; it must
 * resolve to the IME height in physical pixels, or `null` when the native side
 * cannot answer (keep the last value then).
 */
export function installKeyboardInsetBridge(
  read: () => Promise<NativeInsets | null> = readNativeInsets,
): () => void {
  // Consumers treat "no keyboard" as the default state, so a first read of 0
  // must not be announced as a change.
  let last = 0
  let fastUntil = 0
  let timer = 0
  let disposed = false
  let inFlight = false
  let reported = false

  const publish = (imePx: number) => {
    if (imePx === last) return
    last = imePx
    const host = window as unknown as { __notesKbInsetPx?: number }
    host.__notesKbInsetPx = imePx
    window.dispatchEvent(new CustomEvent(EVENT_NAME, { detail: imePx }))
  }

  const arm = () => {
    if (disposed) return
    window.clearTimeout(timer)
    // Fast while a keyboard is up (to catch a dismissal), otherwise only for the
    // window around a focus change; then stop polling entirely.
    const active = last > 0 || performance.now() < fastUntil
    if (!active) return
    timer = window.setTimeout(() => void tick(), FAST_MS)
  }

  const tick = async () => {
    if (disposed || inFlight) return
    inFlight = true
    try {
      const insets = await read()
      // null = not measurable right now (first layout, non-Android build):
      // keeping the previous value beats collapsing a lifted panel.
      if (insets && Number.isFinite(insets.ime)) publish(Math.max(0, insets.ime))
    } catch (error) {
      // Browser preview or an app built without the command: report once rather
      // than swallow a broken bridge, then stop asking.
      if (!reported) {
        reported = true
        console.warn('[keyboard-inset] bridge unavailable:', error)
      }
      disposed = true
      return
    } finally {
      inFlight = false
    }
    arm()
  }

  const bump = () => {
    if (disposed) return
    fastUntil = performance.now() + FOCUS_WINDOW_MS
    arm()
  }

  const onFocusIn = (e: FocusEvent) => {
    if (isEditableTarget(e.target)) bump()
  }
  const onFocusOut = () => bump()
  const onVisibility = () => {
    if (!document.hidden) bump()
  }

  document.addEventListener('focusin', onFocusIn)
  document.addEventListener('focusout', onFocusOut)
  document.addEventListener('visibilitychange', onVisibility)
  if (isEditableTarget(document.activeElement)) bump()

  return () => {
    disposed = true
    window.clearTimeout(timer)
    document.removeEventListener('focusin', onFocusIn)
    document.removeEventListener('focusout', onFocusOut)
    document.removeEventListener('visibilitychange', onVisibility)
  }
}
