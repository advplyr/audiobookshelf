const crypto = require('crypto')

/**
 * Sign an Audible API request with the device private key (SHA256withRSA).
 * The signed string is method, path (including query), timestamp, body, and ADP token.
 *
 * @param {string} method
 * @param {string} path
 * @param {string} body
 * @param {string} adpToken
 * @param {string} privateKeyPem
 * @param {Date} now
 * @returns {{ 'x-adp-token': string, 'x-adp-alg': string, 'x-adp-signature': string }}
 */
function signRequest(method, path, body, adpToken, privateKeyPem, now) {
  const date = now.toISOString()
  const payload = `${method}\n${path}\n${date}\n${body || ''}\n${adpToken}`
  const signature = crypto.sign('RSA-SHA256', Buffer.from(payload), privateKeyPem)
  return {
    'x-adp-token': adpToken,
    'x-adp-alg': 'SHA256withRSA:1.0',
    'x-adp-signature': `${signature.toString('base64')}:${date}`
  }
}

module.exports = {
  signRequest
}
