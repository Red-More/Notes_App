/**
 * The bundled legal documents.
 *
 * `docs/*.md` is the single source of truth (the website publishes the same
 * files), and Vite inlines them at build time — the consent gate has to be
 * readable with no network, on a device that has never reached the app's
 * servers. This module is the only place that imports the raw text, so the
 * version marker and the rendered copy can never drift apart.
 */

import privacySource from '../../docs/PRIVACY.md?raw'
import termsSource from '../../docs/TERMS.md?raw'
import { versionFromDocs } from './consent'

export { privacySource, termsSource }

/** Version marker of the shipped documents; consent must match it exactly. */
export const LEGAL_VERSION = versionFromDocs(termsSource, privacySource)
