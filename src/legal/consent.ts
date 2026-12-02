/**
 * First-launch legal consent record.
 *
 * The app has no account and no server, so "agreed" can only ever be a promise
 * made to this device: the record lives in localStorage next to the other
 * device-local preferences. It stores the document version it was accepted
 * against, so rewriting a policy re-opens the gate.
 *
 * Nothing here touches the network, and the record holds no personal data —
 * only a version marker and a local timestamp.
 */

const STORAGE_KEY = 'notes:legal-consent'

export interface ConsentRecord {
  /** Version marker of the documents that were accepted (see `versionFromDocs`). */
  version: string
  /** Local `YYYY-MM-DD HH:mm:ss` of the acceptance; kept for the audit trail. */
  acceptedAt: string
}

/** The `更新日期：YYYY-MM-DD` line a policy carries, or `''` when it has none. */
export function extractUpdateDate(source: string): string {
  const match = source.match(/更新日期[：:]\s*(\d{4}-\d{2}-\d{2})/)
  return match?.[1] ?? ''
}

/**
 * FNV-1a over the source text, base36.
 *
 * Only used when a document lost its 更新日期 line: the version must still move
 * when the wording changes, otherwise a policy rewrite silently stops asking.
 */
function fingerprint(source: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < source.length; i += 1) {
    hash ^= source.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(36)
}

/**
 * Version marker for a pair of legal documents.
 *
 * Both documents date-stamp themselves, so the accepted version is the two
 * dates joined: bumping either one re-triggers consent. A missing date falls
 * back to a content fingerprint of that document.
 */
export function versionFromDocs(termsSource: string, privacySource: string): string {
  const part = (source: string) => extractUpdateDate(source) || `h${fingerprint(source)}`
  return `${part(termsSource)}+${part(privacySource)}`
}

/** Persisted record, or `null` when nothing was ever accepted / the store is unusable. */
export function readConsent(): ConsentRecord | null {
  let raw: string | null = null
  try {
    raw = localStorage.getItem(STORAGE_KEY)
  } catch {
    // A WebView with storage disabled: treat it as "never agreed" rather than
    // crashing before the first screen can paint.
    return null
  }
  if (!raw) return null
  try {
    const data = JSON.parse(raw) as Partial<ConsentRecord>
    if (typeof data?.version !== 'string' || !data.version) return null
    return {
      version: data.version,
      acceptedAt: typeof data.acceptedAt === 'string' ? data.acceptedAt : '',
    }
  } catch {
    return null
  }
}

function localStamp(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/** Store the acceptance of `version`; returns the record that was written. */
export function writeConsent(version: string): ConsentRecord {
  const record: ConsentRecord = { version, acceptedAt: localStamp() }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(record))
  } catch {
    // Storage unavailable: the gate will simply ask again next launch. The
    // session must still continue, so the in-memory record is returned.
  }
  return record
}

/** Whether the recorded acceptance still covers the documents as they are now. */
export function isConsentCurrent(record: ConsentRecord | null, version: string): boolean {
  return record != null && record.version === version
}
