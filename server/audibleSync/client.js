const { signRequest } = require('./sign')
const {
  APP_NAME,
  APP_VERSION,
  OS_VERSION,
  SOFTWARE_VERSION,
  DEVICE_MODEL,
  DEVICE_NAME,
  DEVICE_TYPE,
  LAST_POSITIONS_CHUNK,
  TOKEN_SKEW_MS,
  REQUEST_TIMEOUT_MS,
  MAX_RESPONSE_BYTES
} = require('./constants')
const { clientId } = require('./oauth')
const { normalizeAsin } = require('./conflict')

class AudibleStatusError extends Error {
  /**
   * @param {number} status
   */
  constructor(status) {
    super(`Audible HTTP ${status}`)
    this.name = 'AudibleStatusError'
    this.status = status
  }
}

/**
 * Audible and Amazon device API. Positions are read from
 * GET /1.0/annotations/lastpositions. ACRs come from that payload, the user's
 * library (GET /1.0/library), or a license request. Positions are written with
 * PUT /1.0/lastpositions/{asin}, which is the endpoint the official clients and
 * the live-tested sync use.
 */
class AudibleClient {
  /**
   * @param {{ amazonBase?: string, audibleBase?: string, now?: () => Date, fetchImpl?: typeof fetch }} [options]
   */
  constructor(options = {}) {
    this.amazonBase = options.amazonBase || ''
    this.audibleBase = options.audibleBase || ''
    this.now = options.now || (() => new Date())
    this.fetchImpl = options.fetchImpl || globalThis.fetch
  }

  /**
   * @param {{ domain: string }} market
   */
  amazonUrl(market) {
    return (this.amazonBase || `https://api.amazon.${market.domain}`).replace(/\/$/, '')
  }

  /**
   * @param {{ domain: string }} market
   */
  audibleUrl(market) {
    return (this.audibleBase || `https://api.audible.${market.domain}`).replace(/\/$/, '')
  }

  /**
   * @param {{ code: string, domain: string }} market
   * @param {string} code
   * @param {string} verifier
   * @param {string} serial
   * @param {AbortSignal} [signal]
   */
  async register(market, code, verifier, serial, signal) {
    const body = {
      requested_token_type: ['bearer', 'mac_dms', 'website_cookies', 'store_authentication_cookie'],
      cookies: { website_cookies: [], domain: `.amazon.${market.domain}` },
      registration_data: {
        domain: 'Device',
        app_version: APP_VERSION,
        device_serial: serial,
        device_type: DEVICE_TYPE,
        device_name: `%FIRST_NAME%%FIRST_NAME_POSSESSIVE_STRING%%DUPE_STRATEGY_1ST%${DEVICE_NAME}`,
        os_version: OS_VERSION,
        software_version: SOFTWARE_VERSION,
        device_model: DEVICE_MODEL,
        app_name: APP_NAME
      },
      auth_data: {
        client_id: clientId(serial),
        authorization_code: code,
        code_verifier: verifier,
        code_algorithm: 'SHA-256',
        client_domain: 'DeviceLegacy'
      },
      requested_extensions: ['device_info', 'customer_info']
    }
    const response = await this.requestJson('POST', `${this.amazonUrl(market)}/auth/register`, { body, signal })
    const bearer = response?.response?.success?.tokens?.bearer || {}
    const mac = response?.response?.success?.tokens?.mac_dms || {}
    const credentials = {
      accessToken: bearer.access_token || '',
      refreshToken: bearer.refresh_token || '',
      expiresAt: this.now().getTime() + parseExpiresIn(bearer.expires_in) * 1000,
      adpToken: mac.adp_token || '',
      devicePrivateKey: mac.device_private_key || '',
      deviceSerial: serial
    }
    if (!credentials.accessToken || !credentials.refreshToken || !credentials.adpToken || !credentials.devicePrivateKey) {
      throw new Error('Audible device registration returned an incomplete token response')
    }
    return credentials
  }

  /**
   * @param {{ domain: string }} market
   * @param {object} credentials
   * @param {AbortSignal} [signal]
   */
  async refresh(market, credentials, signal) {
    const form = new URLSearchParams({
      app_name: APP_NAME,
      app_version: APP_VERSION,
      source_token: credentials.refreshToken,
      requested_token_type: 'access_token',
      source_token_type: 'refresh_token'
    })
    const response = await this.requestJson('POST', `${this.amazonUrl(market)}/auth/token`, {
      bodyText: form.toString(),
      contentType: 'application/x-www-form-urlencoded',
      signal
    })
    if (!response?.access_token) {
      throw new Error('Audible token refresh returned an empty access token')
    }
    return {
      ...credentials,
      accessToken: response.access_token,
      expiresAt: this.now().getTime() + parseExpiresIn(response.expires_in) * 1000
    }
  }

  /**
   * @param {{ domain: string }} market
   * @param {string} accessToken
   * @param {AbortSignal} [signal]
   */
  async deregister(market, accessToken, signal) {
    await this.requestJson('POST', `${this.amazonUrl(market)}/auth/deregister`, {
      body: { deregister_all_existing_accounts: false },
      headers: { Authorization: `Bearer ${accessToken}` },
      signal
    })
  }

  /**
   * @param {{ domain: string }} market
   * @param {object} credentials
   * @param {string[]} asins
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ positions: Record<string, object>, credentials: object }>}
   */
  async lastPositions(market, credentials, asins, signal) {
    const positions = {}
    let cred = credentials
    for (let start = 0; start < asins.length; start += LAST_POSITIONS_CHUNK) {
      const chunk = asins.slice(start, start + LAST_POSITIONS_CHUNK)
      const result = await this.lastPositionsChunk(market, cred, chunk, positions, signal)
      cred = result.credentials
    }
    return { positions, credentials: cred }
  }

  async lastPositionsChunk(market, credentials, asins, positions, signal) {
    if (!asins.length) return { credentials }
    const path = `/1.0/annotations/lastpositions?${new URLSearchParams({ asins: asins.join(',') }).toString()}`
    try {
      const result = await this.signedJson(market, credentials, 'GET', path, null, signal)
      for (const annot of result.json?.asin_last_position_heard_annots || []) {
        const position = {
          asin: normalizeAsin(annot.asin),
          positionMs: parseMillis(annot.last_position_heard?.position_ms),
          lastUpdated: parseLastUpdated(annot.last_position_heard?.last_updated),
          status: annot.last_position_heard?.status || '',
          acr: typeof annot.acr === 'string' ? annot.acr : ''
        }
        if (position.asin) positions[position.asin] = position
      }
      return { credentials: result.credentials }
    } catch (error) {
      if (asins.length > 1 && isOverflow(error)) {
        const mid = Math.floor(asins.length / 2)
        const left = await this.lastPositionsChunk(market, credentials, asins.slice(0, mid), positions, signal)
        return this.lastPositionsChunk(market, left.credentials, asins.slice(mid), positions, signal)
      }
      throw error
    }
  }

  /**
   * Page the user's Audible library and collect ACRs keyed by ASIN.
   * @returns {Promise<{ acrs: Map<string, string>, credentials: object }>}
   */
  async libraryAcrs(market, credentials, signal) {
    const acrs = new Map()
    let cred = credentials
    for (let page = 0; page < 20; page++) {
      const path = `/1.0/library?${new URLSearchParams({
        num_results: '100',
        page: String(page),
        response_groups: 'product_attrs,product_desc,product_details'
      }).toString()}`
      const result = await this.signedJson(market, cred, 'GET', path, null, signal)
      cred = result.credentials
      const items = result.json?.items || result.json?.products || []
      if (!items.length) break
      for (const item of items) {
        const asin = normalizeAsin(item?.asin)
        const acr = acrFromItem(item)
        if (asin && acr) acrs.set(asin, acr)
      }
      if (items.length < 100) break
    }
    return { acrs, credentials: cred }
  }

  /**
   * @returns {Promise<{ acr: string, credentials: object }>}
   */
  async libraryItemAcr(market, credentials, asin, signal) {
    const path = `/1.0/library/${encodeURIComponent(asin)}?response_groups=product_attrs,product_desc,product_details`
    try {
      const result = await this.signedJson(market, credentials, 'GET', path, null, signal)
      return { acr: acrFromItem(result.json) || findAcr(result.json), credentials: result.credentials }
    } catch (error) {
      if (error instanceof AudibleStatusError && (error.status === 404 || error.status === 400)) {
        return { acr: '', credentials }
      }
      throw error
    }
  }

  /**
   * @returns {Promise<{ acr: string, credentials: object }>}
   */
  async licenseAcr(market, credentials, asin, signal) {
    const path = `/1.0/content/${encodeURIComponent(asin)}/licenserequest`
    try {
      const result = await this.signedJson(
        market,
        credentials,
        'POST',
        path,
        {
          supported_drm_types: ['Mpeg', 'Adrm'],
          quality: 'High',
          consumption_type: 'Streaming',
          response_groups: 'content_reference, last_position_heard'
        },
        signal
      )
      return { acr: findAcr(result.json), credentials: result.credentials }
    } catch (error) {
      if (error instanceof AudibleStatusError) return { acr: '', credentials }
      throw error
    }
  }

  /**
   * @returns {Promise<{ credentials: object }>}
   */
  async putPosition(market, credentials, asin, acr, positionMs, signal) {
    const path = `/1.0/lastpositions/${encodeURIComponent(asin)}`
    const result = await this.signedJson(market, credentials, 'PUT', path, { asin, position_ms: positionMs, acr }, signal)
    return { credentials: result.credentials }
  }

  async ensureFresh(market, credentials, signal) {
    if (!credentials.expiresAt || this.now().getTime() + TOKEN_SKEW_MS < credentials.expiresAt) {
      return credentials
    }
    return this.refresh(market, credentials, signal)
  }

  async signedJson(market, credentials, method, path, body, signal) {
    const payload = body == null ? '' : JSON.stringify(body)
    let cred = await this.ensureFresh(market, credentials, signal)
    const send = async (current) => {
      const headers = signRequest(method, path, payload, current.adpToken, current.devicePrivateKey, this.now())
      return this.requestJson(method, `${this.audibleUrl(market)}${path}`, {
        bodyText: payload,
        contentType: body == null ? '' : 'application/json',
        headers,
        signal
      })
    }
    try {
      const json = await send(cred)
      return { json, credentials: cred }
    } catch (error) {
      if (!isUnauthorized(error)) throw error
      cred = await this.refresh(market, cred, signal)
      const json = await send(cred)
      return { json, credentials: cred }
    }
  }

  /**
   * @param {string} method
   * @param {string} url
   * @param {{ body?: object, bodyText?: string, contentType?: string, headers?: Record<string, string>, signal?: AbortSignal }} [options]
   */
  async requestJson(method, url, options = {}) {
    const headers = { Accept: 'application/json', ...(options.headers || {}) }
    let body
    if (options.bodyText != null && options.bodyText !== '') {
      body = options.bodyText
      if (options.contentType) headers['Content-Type'] = options.contentType
    } else if (options.body != null) {
      body = JSON.stringify(options.body)
      headers['Content-Type'] = 'application/json'
    }
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(), REQUEST_TIMEOUT_MS)
    if (options.signal) {
      if (options.signal.aborted) timeout.abort()
      else options.signal.addEventListener('abort', () => timeout.abort(), { once: true })
    }
    let response
    try {
      response = await this.fetchImpl(url, { method, headers, body, signal: timeout.signal })
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
        const aborted = new Error('Audible request aborted')
        aborted.name = error.name
        throw aborted
      }
      throw new Error('Audible request failed')
    } finally {
      clearTimeout(timer)
    }
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length > MAX_RESPONSE_BYTES) {
      throw new Error('Audible response exceeded the size limit')
    }
    if (response.status < 200 || response.status >= 300) {
      throw new AudibleStatusError(response.status)
    }
    if (!buffer.length) return null
    try {
      return JSON.parse(buffer.toString('utf8'))
    } catch {
      throw new Error('Unable to decode Audible response')
    }
  }
}

function parseExpiresIn(value) {
  if (value == null || value === '') return 3600
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return Number.parseInt(value, 10)
  throw new Error('Audible token response has an unexpected expires_in')
}

function isUnauthorized(error) {
  return error instanceof AudibleStatusError && (error.status === 401 || error.status === 403)
}

function isOverflow(error) {
  return error instanceof AudibleStatusError && (error.status === 400 || error.status === 414)
}

function acrFromItem(item) {
  if (!item || typeof item !== 'object') return ''
  if (typeof item.acr === 'string' && item.acr) return item.acr
  if (typeof item.content_reference?.acr === 'string') return item.content_reference.acr
  if (typeof item.content_metadata?.content_reference?.acr === 'string') return item.content_metadata.content_reference.acr
  if (Array.isArray(item.items)) {
    for (const child of item.items) {
      const acr = acrFromItem(child)
      if (acr) return acr
    }
  }
  return ''
}

function findAcr(value) {
  if (!value || typeof value !== 'object') return ''
  if (typeof value.acr === 'string' && value.acr) return value.acr
  const children = Array.isArray(value) ? value : Object.values(value)
  for (const child of children) {
    if (child && typeof child === 'object') {
      const acr = findAcr(child)
      if (acr) return acr
    }
  }
  return ''
}

function parseMillis(value) {
  if (value == null || value === '') return 0
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) return Math.trunc(Number(value.trim()))
  return 0
}

function parseLastUpdated(value) {
  if (value == null || value === '') return 0
  if (typeof value === 'number' && Number.isFinite(value)) return normalizeEpoch(Math.trunc(value))
  if (typeof value !== 'string') return 0
  const trimmed = value.trim()
  if (!trimmed) return 0
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return normalizeEpoch(Math.trunc(Number(trimmed)))
  const parsed = Date.parse(trimmed.includes('T') ? trimmed : `${trimmed.replace(' ', 'T')}Z`)
  return Number.isNaN(parsed) ? 0 : parsed
}

function normalizeEpoch(value) {
  if (value > 0 && value < 1e12) return value * 1000
  return value
}

module.exports = {
  AudibleClient,
  AudibleStatusError,
  parseExpiresIn,
  findAcr,
  parseMillis,
  parseLastUpdated
}
