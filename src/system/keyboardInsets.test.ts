import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

import { installKeyboardInsetBridge, isEditableTarget } from './keyboardInsets'

const EVENT = 'notes-keyboard-inset'
const FAST_MS = 120
const FOCUS_WINDOW_MS = 1600

/** Editable stand-ins: the module only needs `closest` on an Element. */
class FakeElement {
  matches: Record<string, boolean>
  constructor(matches: Record<string, boolean> = {}) {
    this.matches = matches
  }
  closest(selector: string) {
    return this.matches[selector] ? this : null
  }
}

const input = new FakeElement({ 'input, textarea, select': true })
const editable = new FakeElement({ '[contenteditable=""], [contenteditable="true"]': true })
const plain = new FakeElement()

/**
 * Re-installed from `beforeEach`: `vi.unstubAllGlobals()` after each test would
 * otherwise take the stubs away from the second test onwards.
 */
function stubDomClasses() {
  vi.stubGlobal('Element', FakeElement)
  vi.stubGlobal(
    'CustomEvent',
    class {
      type: string
      detail: unknown
      constructor(type: string, init: { detail?: unknown }) {
        this.type = type
        this.detail = init?.detail
      }
    },
  )
}

type Harness = {
  events: { detail: unknown }[]
  /** Runs the scheduled poll (the module schedules instead of reading at once). */
  run: () => void
  nextDelay: () => number | undefined
  /** Moves the stubbed clock, e.g. past the focus window. */
  advance: (ms: number) => void
  emit: (type: string, target?: unknown) => void
  /** The stubbed window, so the cached `__notesKbInsetPx` global can be read back. */
  win: Record<string, unknown>
}

function harness(options: { activeElement?: unknown } = {}): Harness {
  const listeners = new Map<string, (event: unknown) => void>()
  const events: { detail: unknown }[] = []
  let pending: (() => void) | undefined
  let delay: number | undefined
  let clock = 1000

  vi.stubGlobal('performance', { now: () => clock })
  const win = {
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners.set(type, fn)
    },
    removeEventListener: (type: string) => {
      listeners.delete(type)
    },
    dispatchEvent: (event: { type: string; detail: unknown }) => {
      if (event.type === EVENT) events.push(event)
      return true
    },
    setTimeout: (fn: () => void, ms: number) => {
      pending = fn
      delay = ms
      return 7
    },
    clearTimeout: () => {
      pending = undefined
      delay = undefined
    },
  } as Record<string, unknown>
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', {
    hidden: false,
    activeElement: options.activeElement ?? null,
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners.set(type, fn)
    },
    removeEventListener: (type: string) => {
      listeners.delete(type)
    },
  })
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Linux; Android 13)' })

  return {
    events,
    run: () => {
      const fn = pending
      pending = undefined
      delay = undefined
      fn?.()
    },
    nextDelay: () => delay,
    advance: (ms) => {
      clock += ms
    },
    emit: (type, target) => listeners.get(type)?.({ target }),
    win,
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

/** focusin schedules a poll; drive it and let the read settle. */
const pollOnce = async (h: Harness) => {
  h.run()
  await flush()
}

beforeEach(() => {
  invoke.mockReset()
  stubDomClasses()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('editable detection', () => {
  it('accepts form fields and contenteditable surfaces', () => {
    expect(isEditableTarget(input)).toBe(true)
    expect(isEditableTarget(editable)).toBe(true)
  })

  it('rejects ordinary nodes and non-elements', () => {
    expect(isEditableTarget(plain)).toBe(false)
    expect(isEditableTarget(null)).toBe(false)
    expect(isEditableTarget('input')).toBe(false)
  })
})

describe('keyboard inset bridge', () => {
  it('never reads while nothing editable has focus', async () => {
    const h = harness()
    const read = vi.fn().mockResolvedValue({ bottom: 0, ime: 0 })
    const uninstall = installKeyboardInsetBridge(read)
    await flush()
    expect(read).not.toHaveBeenCalled()

    h.emit('focusin', plain)
    await pollOnce(h)
    expect(read).not.toHaveBeenCalled()
    uninstall()
  })

  it('publishes a changed keyboard height in physical pixels', async () => {
    const h = harness()
    const read = vi
      .fn()
      .mockResolvedValueOnce({ bottom: 0, ime: 900 })
      .mockResolvedValue({ bottom: 0, ime: 900 })
    const uninstall = installKeyboardInsetBridge(read)

    h.emit('focusin', input)
    await pollOnce(h)
    expect(read).toHaveBeenCalledTimes(1)
    expect(h.events.map((e) => e.detail)).toEqual([900])
    // The cached global lets a panel mounted later read the current inset.
    expect(h.win.__notesKbInsetPx).toBe(900)
    await pollOnce(h)
    expect(h.events).toHaveLength(1)
    uninstall()
  })

  it('keeps the fast rate while the keyboard is up and reports the dismissal', async () => {
    const h = harness()
    const read = vi
      .fn()
      .mockResolvedValueOnce({ bottom: 0, ime: 900 })
      .mockResolvedValueOnce({ bottom: 0, ime: 900 })
      .mockResolvedValue({ bottom: 0, ime: 0 })
    const uninstall = installKeyboardInsetBridge(read)

    h.emit('focusin', input)
    expect(h.nextDelay()).toBe(FAST_MS)
    await pollOnce(h)
    await pollOnce(h)
    await pollOnce(h)
    expect(h.events.map((e) => e.detail)).toEqual([900, 0])
    uninstall()
  })

  it('winds down to no polling once the focus window passes with no keyboard', async () => {
    const h = harness()
    const read = vi.fn().mockResolvedValue({ bottom: 0, ime: 0 })
    const uninstall = installKeyboardInsetBridge(read)

    h.emit('focusin', input)
    await pollOnce(h)
    expect(read).toHaveBeenCalledTimes(1)
    // A zero keyboard is the default state, so nothing was announced.
    expect(h.events).toHaveLength(0)

    h.advance(FOCUS_WINDOW_MS + 1000)
    await pollOnce(h)
    expect(h.nextDelay()).toBeUndefined()
    await pollOnce(h)
    expect(read).toHaveBeenCalledTimes(2)
    uninstall()
  })

  it('starts polling when an editable already has focus on install', async () => {
    const h = harness({ activeElement: input })
    const read = vi.fn().mockResolvedValue({ bottom: 0, ime: 600 })
    const uninstall = installKeyboardInsetBridge(read)

    expect(h.nextDelay()).toBe(FAST_MS)
    await pollOnce(h)
    expect(read).toHaveBeenCalledTimes(1)
    expect(h.events.map((e) => e.detail)).toEqual([600])
    uninstall()
  })

  it('keeps the last value when the native side cannot answer', async () => {
    const h = harness()
    const read = vi
      .fn()
      .mockResolvedValueOnce({ bottom: 0, ime: 900 })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ bottom: 0, ime: Number.NaN })
    const uninstall = installKeyboardInsetBridge(read)

    h.emit('focusin', input)
    await pollOnce(h)
    await pollOnce(h)
    await pollOnce(h)
    expect(h.events.map((e) => e.detail)).toEqual([900])
    uninstall()
  })

  it('warns once and stops when the command does not exist', async () => {
    const h = harness()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const read = vi.fn().mockRejectedValue(new Error('no such command'))
    const uninstall = installKeyboardInsetBridge(read)

    h.emit('focusin', input)
    await pollOnce(h)
    expect(warn).toHaveBeenCalledTimes(1)
    await pollOnce(h)
    expect(read).toHaveBeenCalledTimes(1)
    warn.mockRestore()
    uninstall()
  })

  it('re-arms when the page becomes visible again', async () => {
    const h = harness()
    const read = vi.fn().mockResolvedValue({ bottom: 0, ime: 0 })
    const uninstall = installKeyboardInsetBridge(read)

    h.emit('visibilitychange')
    await pollOnce(h)
    expect(read).toHaveBeenCalledTimes(1)
    uninstall()
    h.emit('visibilitychange')
    await pollOnce(h)
    expect(read).toHaveBeenCalledTimes(1)
  })
})
