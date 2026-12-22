const { DEADBAND_MS } = require('./constants')

const ASIN_PATTERN = /^[A-Z0-9]{10}$/
const ASIN_IN_PATH = /\[([A-Za-z0-9]{10})\]/

/**
 * @param {string} value
 * @returns {string}
 */
function normalizeAsin(value) {
  const asin = String(value || '').trim().toUpperCase()
  return ASIN_PATTERN.test(asin) ? asin : ''
}

/**
 * Prefer the catalog ASIN (`books.asin`, exposed as media.metadata.asin).
 * A bracketed 10-character tag in the folder path is the fallback.
 *
 * @param {{ asin?: string, metadata?: { asin?: string }, relPath?: string, path?: string }} book
 * @returns {string}
 */
function itemAsin(book) {
  const fromMetadata = normalizeAsin(book?.asin || book?.metadata?.asin)
  if (fromMetadata) return fromMetadata
  for (const candidate of [book?.relPath, book?.path]) {
    const match = ASIN_IN_PATH.exec(String(candidate || ''))
    if (!match) continue
    const asin = normalizeAsin(match[1])
    if (asin) return asin
  }
  return ''
}

/**
 * Newest timestamp wins. Differences under the deadband are ignored so the two
 * sides do not ping-pong on clock skew or tiny seeks.
 *
 * @param {number} localMs
 * @param {number} audibleMs
 * @param {number} localPosMs
 * @param {number} audiblePosMs
 * @param {boolean} hasLocal
 * @param {boolean} hasAudible
 * @returns {'skip'|'pull'|'push'}
 */
function resolveConflict(localMs, audibleMs, localPosMs, audiblePosMs, hasLocal, hasAudible) {
  if (!hasLocal && !hasAudible) return 'skip'
  if (!hasAudible) return hasLocal && localPosMs > 0 ? 'push' : 'skip'
  if (!hasLocal) return audiblePosMs > 0 ? 'pull' : 'skip'

  const timeDelta = Math.abs(audibleMs - localMs)
  if (audibleMs !== 0 && localMs !== 0 && timeDelta < DEADBAND_MS) return 'skip'
  if (Math.abs(audiblePosMs - localPosMs) < DEADBAND_MS) return 'skip'
  if (audibleMs > localMs) return 'pull'
  if (localMs > audibleMs) return 'push'
  return 'skip'
}

/**
 * @param {number|string|Date|null|undefined} value
 * @returns {number}
 */
function timeMs(value) {
  if (value == null || value === '') return 0
  if (value instanceof Date) return value.valueOf()
  if (typeof value === 'number') return value
  const parsed = new Date(value).valueOf()
  return Number.isNaN(parsed) ? 0 : parsed
}

module.exports = {
  normalizeAsin,
  itemAsin,
  resolveConflict,
  timeMs
}
