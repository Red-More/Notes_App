import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

import { insetCssPx, installSafeAreaInsets, primeSafeAreaInsets } from './safeArea'

const TOP_TOKEN = '--safe-top-native'
const BOTTOM_TOKEN = '--safe-bottom-native'

type Harness = {
  props: Map<string, string>
  poll: () => void
  cleared: () => number
  emit: (type: string) => void
}

/** Minimal DOM stand-in: the module touches one style property, three listeners, one timer. */
function harness(options: { androidShell?: boolean } = {}): Harness {
  const props = new Map<string, string>()
  const listeners = new Map<string, (event: Event) => void>()
  let poll: (() => void) | undefined
  let cleared = 0
  vi.stubGlobal('window', {
    ...(options.androidShell ? { __TAURI_INTERNALS__: {} } : {}),
    devicePixelRatio: 2,
    addEventListener: (type: string, listener: (event: Event) => void) => {
      listeners.set(type, listener)
    },
    removeEventListener: (type: string) => {
      listeners.delete(type)
    },
    setInterval: (fn: () => void) => {
      poll = fn
      return 1
    },
    clearInterval: () => {
      cleared += 1
    },
  })
  vi.stubGlobal('document', {
    hidden: false,
    documentElement: {
      style: {
        setProperty: (name: string, value: string) => {
          props.set(name, value)
        },
        removeProperty: (name: string) => {
          props.delete(name)
        },
      },
    },
    addEventListener: (type: string, listener: (event: Event) => void) => {
      listeners.set(type, listener)
    },
    removeEventListener: (type: string) => {
      listeners.delete(type)
    },
  })
  return {
    props,
    poll: () => poll?.(),
    cleared: () => cleared,
    emit: (type) => listeners.get(type)?.({} as Event),
  }
}

/** Let the pending `invoke` promise settle. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  invoke.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('native system-bar inset conversion', () => {
  it('converts physical pixels to CSS pixels', () => {
    expect(insetCssPx(72, 3)).toBe(24)
    expect(insetCssPx(96, 2)).toBe(48)
  })

  it('treats a missing or unusable value as no inset', () => {
    expect(insetCssPx(undefined, 3)).toBe(0)
    expect(insetCssPx(null, 3)).toBe(0)
    expect(insetCssPx('72', 3)).toBe(0)
    expect(insetCssPx(-24, 3)).toBe(0)
    expect(insetCssPx(Number.NaN, 3)).toBe(0)
  })

  it('falls back to a 1:1 ratio when the device pixel ratio is unusable', () => {
    expect(insetCssPx(24, 0)).toBe(24)
    expect(insetCssPx(24, Number.NaN)).toBe(24)
  })
})

describe('native system-bar inset bridge', () => {
  it('publishes both top and bottom insets on mount', async () => {
    const { props } = harness()
    invoke.mockResolvedValue({ top: 96, bottom: 72 })
    const uninstall = installSafeAreaInsets()
    await flush()
    expect(invoke).toHaveBeenCalledWith('safe_area_insets')
    expect(props.get(TOP_TOKEN)).toBe('48px')
    expect(props.get(BOTTOM_TOKEN)).toBe('36px')
    uninstall()
  })

  it('follows a system-bar change picked up by the poll', async () => {
    const { props, poll } = harness()
    invoke.mockResolvedValue({ top: 96, bottom: 72 })
    const uninstall = installSafeAreaInsets()
    await flush()
    invoke.mockResolvedValue({ top: 104, bottom: 96 })
    poll()
    await flush()
    expect(props.get(TOP_TOKEN)).toBe('52px')
    expect(props.get(BOTTOM_TOKEN)).toBe('48px')
    uninstall()
  })

  it('re-reads when the viewport or visibility changes', async () => {
    const { props, emit } = harness()
    invoke.mockResolvedValue({ top: 80, bottom: 48 })
    const uninstall = installSafeAreaInsets()
    await flush()
    invoke.mockResolvedValue({ top: 80, bottom: 0 })
    emit('orientationchange')
    await flush()
    expect(props.get(TOP_TOKEN)).toBe('40px')
    expect(props.get(BOTTOM_TOKEN)).toBe('0px')
    uninstall()
  })

  it('keeps the last value while the native side cannot measure', async () => {
    const { props, poll } = harness()
    invoke.mockResolvedValue({ top: 96, bottom: 72 })
    const uninstall = installSafeAreaInsets()
    await flush()
    invoke.mockResolvedValue(null)
    poll()
    await flush()
    expect(props.get(TOP_TOKEN)).toBe('48px')
    expect(props.get(BOTTOM_TOKEN)).toBe('36px')
    uninstall()
  })

  it('keeps the layout alive and reports a missing command once', async () => {
    const { props, poll } = harness()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    invoke.mockRejectedValue(new Error('not a Tauri window'))
    const uninstall = installSafeAreaInsets()
    await flush()
    expect(props.has(TOP_TOKEN)).toBe(false)
    expect(props.has(BOTTOM_TOKEN)).toBe(false)
    poll()
    await flush()
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
    uninstall()
  })

  it('removes both tokens and stops polling on teardown', async () => {
    const { props, poll, cleared } = harness()
    invoke.mockResolvedValue({ top: 96, bottom: 72 })
    installSafeAreaInsets()()
    expect(cleared()).toBe(1)
    expect(props.has(TOP_TOKEN)).toBe(false)
    expect(props.has(BOTTOM_TOKEN)).toBe(false)
    invoke.mockClear()
    poll()
    await flush()
    expect(invoke).not.toHaveBeenCalled()
  })
})

describe('first-paint priming', () => {
  beforeEach(() => {
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Linux; Android 14) Mobile' })
  })

  it('applies both tokens before the shell renders', async () => {
    const { props } = harness({ androidShell: true })
    invoke.mockResolvedValue({ top: 96, bottom: 72 })
    await primeSafeAreaInsets()
    expect(invoke).toHaveBeenCalledWith('safe_area_insets', { timeoutMs: 10000 })
    expect(props.get(TOP_TOKEN)).toBe('48px')
    expect(props.get(BOTTOM_TOKEN)).toBe('36px')
  })

  it('skips the native call outside the Android shell', async () => {
    harness()
    await primeSafeAreaInsets()
    expect(invoke).not.toHaveBeenCalled()
  })

  it('keeps the 0px defaults when the bridge rejects', async () => {
    const { props } = harness({ androidShell: true })
    invoke.mockRejectedValue(new Error('no command'))
    await expect(primeSafeAreaInsets()).resolves.toBeUndefined()
    expect(props.has(TOP_TOKEN)).toBe(false)
    expect(props.has(BOTTOM_TOKEN)).toBe(false)
  })
})
