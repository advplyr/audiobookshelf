const crypto = require('crypto')

/** Domain-separated from the JWT signing key so the two uses cannot be swapped. */
const KEY_INFO = 'audiobookshelf-audible-v1'

/**
 * Derive a 32-byte AES-256-GCM key from the server token secret.
 * @param {string|Buffer} secret
 * @returns {Buffer}
 */
function deriveKey(secret) {
  if (!secret || (Buffer.isBuffer(secret) && secret.length === 0)) {
    throw new Error('Audible encryption secret is empty')
  }
  const secretBytes = Buffer.isBuffer(secret) ? secret : Buffer.from(String(secret))
  return crypto.createHash('sha256').update(Buffer.concat([Buffer.from(KEY_INFO), secretBytes])).digest()
}

/**
 * Encrypt a UTF-8 string. Layout is nonce || ciphertext || tag, matching AES-GCM.
 * @param {Buffer} key
 * @param {string} plaintext
 * @returns {string} base64 ciphertext
 */
function encryptString(key, plaintext) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([iv, encrypted, tag]).toString('base64')
}

/**
 * @param {Buffer} key
 * @param {string} encoded
 * @returns {string}
 */
function decryptString(key, encoded) {
  const blob = Buffer.from(String(encoded || ''), 'base64')
  if (blob.length < 12 + 16) {
    throw new Error('Audible ciphertext is truncated')
  }
  const iv = blob.subarray(0, 12)
  const tag = blob.subarray(blob.length - 16)
  const data = blob.subarray(12, blob.length - 16)
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  try {
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
  } catch {
    throw new Error('Unable to decrypt Audible credentials')
  }
}

module.exports = {
  deriveKey,
  encryptString,
  decryptString
}
