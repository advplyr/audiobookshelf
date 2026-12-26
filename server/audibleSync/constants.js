/**
 * Audible marketplace and sync limits. Marketplace ids match the Amazon
 * device-registration flow used by the official Audible iOS app.
 */

const DEVICE_TYPE = 'A2CZJZGLK2JJVM'
const APP_NAME = 'Audible'
const APP_VERSION = '4.60'
const OS_VERSION = '26.2'
const SOFTWARE_VERSION = '46000856'
const DEVICE_MODEL = 'iPhone'
const DEVICE_NAME = 'Audiobookshelf'

const PENDING_TTL_MS = 10 * 60 * 1000
const PULL_COOLDOWN_MS = 45 * 1000
const PUSH_INTERVAL_MS = 3 * 60 * 1000
const DEADBAND_MS = 5000
const FINISH_SLACK_SEC = 5
const LAST_POSITIONS_CHUNK = 25
const TOKEN_SKEW_MS = 60 * 1000
const REQUEST_TIMEOUT_MS = 20 * 1000
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
const SCHEDULE_EVERY_MS = 30 * 1000

const DEFAULT_PULL_TIMEOUT_SECONDS = 3
const MIN_PULL_TIMEOUT_SECONDS = 1
const MAX_PULL_TIMEOUT_SECONDS = 30

const DEFAULT_INTERVAL_MINUTES = 0
const MIN_INTERVAL_MINUTES = 5
const MAX_INTERVAL_MINUTES = 7 * 24 * 60

/** @type {Record<string, { code: string, domain: string, marketplaceId: string }>} */
const MARKETPLACES = {
  us: { code: 'us', domain: 'com', marketplaceId: 'AF2M0KC94RCEA' },
  uk: { code: 'uk', domain: 'co.uk', marketplaceId: 'A2I9A3Q2GNFNGQ' },
  de: { code: 'de', domain: 'de', marketplaceId: 'AN7V1F1VY261K' },
  fr: { code: 'fr', domain: 'fr', marketplaceId: 'A2728XDNODOQ8T' },
  ca: { code: 'ca', domain: 'ca', marketplaceId: 'A2CQZ5RBY40XE' },
  au: { code: 'au', domain: 'com.au', marketplaceId: 'AN7EY7DTAW63G' },
  jp: { code: 'jp', domain: 'co.jp', marketplaceId: 'A1QAP3MOU4173J' },
  in: { code: 'in', domain: 'in', marketplaceId: 'AJO3FBRUE6J4S' },
  it: { code: 'it', domain: 'it', marketplaceId: 'A2N7FU2W2BU2ZC' },
  es: { code: 'es', domain: 'es', marketplaceId: 'ALMIKO4SZCSAR' },
  br: { code: 'br', domain: 'com.br', marketplaceId: 'A10J1VAYUDTYRN' }
}

const MARKETPLACE_ORDER = ['us', 'uk', 'de', 'fr', 'ca', 'au', 'jp', 'in', 'it', 'es', 'br']

function listMarketplaces() {
  return MARKETPLACE_ORDER.map((code) => MARKETPLACES[code])
}

/**
 * @param {string} code
 * @returns {{ code: string, domain: string, marketplaceId: string }}
 */
function lookupMarketplace(code) {
  const market = MARKETPLACES[String(code || '').trim().toLowerCase()]
  if (!market) {
    const error = new Error(`Unsupported Audible marketplace "${code}"`)
    error.statusCode = 400
    throw error
  }
  return market
}

/**
 * @param {number} minutes
 * @returns {number}
 */
function clampIntervalMinutes(minutes) {
  const value = Number(minutes)
  if (!Number.isInteger(value) || (value !== 0 && (value < MIN_INTERVAL_MINUTES || value > MAX_INTERVAL_MINUTES))) {
    const error = new Error(`intervalMinutes must be 0 (off) or between ${MIN_INTERVAL_MINUTES} and ${MAX_INTERVAL_MINUTES}`)
    error.statusCode = 400
    throw error
  }
  return value
}

/**
 * @param {number} seconds
 * @returns {number}
 */
function clampPullTimeoutSeconds(seconds) {
  const value = Number(seconds)
  if (!Number.isInteger(value) || value < MIN_PULL_TIMEOUT_SECONDS || value > MAX_PULL_TIMEOUT_SECONDS) {
    const error = new Error(`pullTimeoutSeconds must be between ${MIN_PULL_TIMEOUT_SECONDS} and ${MAX_PULL_TIMEOUT_SECONDS}`)
    error.statusCode = 400
    throw error
  }
  return value
}

/**
 * Scheduled sweeps are off when the interval is 0. A never-synced account with
 * a positive interval is due immediately.
 *
 * @param {{ enabled: boolean, intervalMinutes: number, lastSyncAt: number }} account
 * @param {number} nowMs
 * @returns {boolean}
 */
function sweepDue(account, nowMs) {
  if (!account?.enabled || !account.intervalMinutes || account.intervalMinutes <= 0) return false
  if (!account.lastSyncAt) return true
  return nowMs - account.lastSyncAt >= account.intervalMinutes * 60 * 1000
}

module.exports = {
  DEVICE_TYPE,
  APP_NAME,
  APP_VERSION,
  OS_VERSION,
  SOFTWARE_VERSION,
  DEVICE_MODEL,
  DEVICE_NAME,
  PENDING_TTL_MS,
  PULL_COOLDOWN_MS,
  PUSH_INTERVAL_MS,
  DEADBAND_MS,
  FINISH_SLACK_SEC,
  LAST_POSITIONS_CHUNK,
  TOKEN_SKEW_MS,
  REQUEST_TIMEOUT_MS,
  MAX_RESPONSE_BYTES,
  SCHEDULE_EVERY_MS,
  DEFAULT_PULL_TIMEOUT_SECONDS,
  MIN_PULL_TIMEOUT_SECONDS,
  MAX_PULL_TIMEOUT_SECONDS,
  DEFAULT_INTERVAL_MINUTES,
  MIN_INTERVAL_MINUTES,
  MAX_INTERVAL_MINUTES,
  MARKETPLACES,
  listMarketplaces,
  lookupMarketplace,
  clampIntervalMinutes,
  clampPullTimeoutSeconds,
  sweepDue
}
