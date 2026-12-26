const crypto = require('crypto')
const { DEVICE_TYPE } = require('./constants')

const SERIAL_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

function randomSerial() {
  const bytes = crypto.randomBytes(40)
  let serial = ''
  for (const byte of bytes) {
    serial += SERIAL_ALPHABET[byte % SERIAL_ALPHABET.length]
  }
  return serial
}

/**
 * Amazon device client id: hex(serial + "#" + device type).
 * @param {string} serial
 * @returns {string}
 */
function clientId(serial) {
  return Buffer.from(`${serial}#${DEVICE_TYPE}`).toString('hex')
}

function newVerifier() {
  return crypto.randomBytes(32).toString('base64url')
}

/**
 * S256 PKCE challenge, unpadded base64url.
 * @param {string} verifier
 * @returns {string}
 */
function challengeS256(verifier) {
  return crypto.createHash('sha256').update(verifier).digest('base64url')
}

/**
 * Standalone external-browser Amazon sign-in URL. The user pastes the final
 * maplanding redirect back to the server; there is no registered redirect URI.
 *
 * @param {{ code: string, domain: string, marketplaceId: string }} market
 * @param {string} serial
 * @param {string} verifier
 * @returns {string}
 */
function oauthUrl(market, serial, verifier) {
  const params = new URLSearchParams({
    'openid.oa2.response_type': 'code',
    'openid.oa2.code_challenge_method': 'S256',
    'openid.oa2.code_challenge': challengeS256(verifier),
    'openid.return_to': `https://www.amazon.${market.domain}/ap/maplanding`,
    'openid.assoc_handle': `amzn_audible_ios_${market.code}`,
    'openid.identity': 'http://specs.openid.net/auth/2.0/identifier_select',
    pageId: 'amzn_audible_ios',
    accountStatusPolicy: 'P1',
    'openid.claimed_id': 'http://specs.openid.net/auth/2.0/identifier_select',
    'openid.mode': 'checkid_setup',
    'openid.ns.oa2': 'http://www.amazon.com/ap/ext/oauth/2',
    'openid.oa2.client_id': `device:${clientId(serial)}`,
    'openid.ns.pape': 'http://specs.openid.net/extensions/pape/1.0',
    marketPlaceId: market.marketplaceId,
    'openid.oa2.scope': 'device_auth_access',
    forceMobileLayout: 'true',
    'openid.ns': 'http://specs.openid.net/auth/2.0',
    'openid.pape.max_auth_age': '0'
  })
  return `https://www.amazon.${market.domain}/ap/signin?${params.toString()}`
}

/**
 * @param {string} redirect
 * @returns {string}
 */
function authorizationCode(redirect) {
  const value = String(redirect || '').trim()
  if (!value) {
    const error = new Error('Redirect URL is missing the Amazon authorization code')
    error.statusCode = 400
    throw error
  }
  let code = ''
  try {
    code = new URL(value).searchParams.get('openid.oa2.authorization_code') || ''
  } catch {
    code = ''
  }
  if (!code) {
    const query = value.startsWith('?') ? value.slice(1) : value
    code = new URLSearchParams(query).get('openid.oa2.authorization_code') || ''
  }
  if (!code) {
    const error = new Error('Redirect URL is missing the Amazon authorization code')
    error.statusCode = 400
    throw error
  }
  return code
}

module.exports = {
  randomSerial,
  clientId,
  newVerifier,
  challengeS256,
  oauthUrl,
  authorizationCode
}
