import { afterEach, describe, expect, it, vi } from 'vitest'
import { LEGAL_VERSION } from './documents'
import {
  extractUpdateDate,
  isConsentCurrent,
  readConsent,
  versionFromDocs,
  writeConsent,
} from './consent'

const STORAGE_KEY = 'notes:legal-consent'

function fakeStorage(initial?: Record<string, string>): Storage {
  const data = new Map(Object.entries(initial ?? {}))
  return {
    get length() {
      return data.size
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => Array.from(data.keys())[index] ?? null,
    removeItem: (key: string) => {
      data.delete(key)
    },
    setItem: (key: string, value: string) => {
      data.set(key, value)
    },
  }
}

const TERMS = '# 用户协议\n\n- 更新日期：2026-11-24\n'
const PRIVACY = '# 隐私政策\n\n- 更新日期：2026-11-24\n'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('legal document version', () => {
  it('reads the 更新日期 line in both punctuation styles', () => {
    expect(extractUpdateDate(TERMS)).toBe('2026-11-24')
    expect(extractUpdateDate('- 更新日期: 2025-01-05')).toBe('2025-01-05')
    expect(extractUpdateDate('没有任何日期的正文')).toBe('')
  })

  it('keys the record on both documents so either rewrite re-asks', () => {
    const base = versionFromDocs(TERMS, PRIVACY)
    expect(base).toBe('2026-11-24+2026-11-24')
    expect(versionFromDocs(TERMS.replace('2026-11-24', '2026-12-01'), PRIVACY)).not.toBe(base)
    expect(versionFromDocs(TERMS, PRIVACY.replace('2026-11-24', '2026-12-01'))).not.toBe(base)
  })

  it('falls back to a content fingerprint when a date line is missing', () => {
    const undated = '# 隐私政策\n\n正文'
    const withDate = versionFromDocs(TERMS, PRIVACY)
    const without = versionFromDocs(TERMS, undated)
    expect(without).not.toBe(withDate)
    expect(without).toMatch(/^2026-11-24\+h/)
    // Same text -> same version; edited text -> new version.
    expect(versionFromDocs(TERMS, undated)).toBe(without)
    expect(versionFromDocs(TERMS, `${undated}\n新增一条`)).not.toBe(without)
  })
})

describe('consent record', () => {
  it('is absent until written and matches only its own version', () => {
    vi.stubGlobal('localStorage', fakeStorage())
    expect(readConsent()).toBeNull()
    expect(isConsentCurrent(null, 'v1')).toBe(false)

    const record = writeConsent('v1')
    expect(readConsent()).toEqual(record)
    expect(isConsentCurrent(record, 'v1')).toBe(true)
    expect(isConsentCurrent(record, 'v2')).toBe(false)
    expect(record.acceptedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  })

  it('survives an upgrade by keeping the version it was accepted against', () => {
    vi.stubGlobal(
      'localStorage',
      fakeStorage({ [STORAGE_KEY]: JSON.stringify({ version: '2026-11-24+2026-11-24' }) }),
    )
    const record = readConsent()
    expect(record).not.toBeNull()
    expect(isConsentCurrent(record, '2026-11-24+2026-11-24')).toBe(true)
    expect(isConsentCurrent(record, '2026-11-24+2026-12-01')).toBe(false)
  })

  it('ignores a malformed or empty record instead of throwing', () => {
    for (const raw of ['not json', '{}', '{"version":123}', '[]', '""']) {
      vi.stubGlobal('localStorage', fakeStorage({ [STORAGE_KEY]: raw }))
      expect(readConsent()).toBeNull()
    }
  })

  it('treats an unusable storage as never agreed and still accepts in-session', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('SecurityError')
      },
      setItem: () => {
        throw new Error('QuotaExceeded')
      },
    } as unknown as Storage)
    expect(readConsent()).toBeNull()
    expect(writeConsent('v1').version).toBe('v1')
  })
})

describe('shipped legal documents', () => {
  // If either docs/*.md loses its 更新日期 line, consent silently falls back to
  // a content fingerprint: every rewording then re-asks the user. This guards
  // the single source of truth instead of letting that slip through unnoticed.
  it('is versioned by the dated revision of both texts', () => {
    expect(LEGAL_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}\+\d{4}-\d{2}-\d{2}$/)
  })
})
