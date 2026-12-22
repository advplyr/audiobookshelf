const { Op } = require('sequelize')
const Logger = require('../Logger')
const Database = require('../Database')
const SocketAuthority = require('../SocketAuthority')
const AudibleAccount = require('../models/AudibleAccount')
const AudiblePendingLogin = require('../models/AudiblePendingLogin')
const AudibleAcr = require('../models/AudibleAcr')
const { AudibleClient } = require('../audibleSync/client')
const { deriveKey } = require('../audibleSync/crypto')
const { randomSerial, newVerifier, oauthUrl, authorizationCode } = require('../audibleSync/oauth')
const { itemAsin, resolveConflict, timeMs } = require('../audibleSync/conflict')
const {
  PENDING_TTL_MS,
  PULL_COOLDOWN_MS,
  PUSH_INTERVAL_MS,
  DEADBAND_MS,
  FINISH_SLACK_SEC,
  SCHEDULE_EVERY_MS,
  DEFAULT_PULL_TIMEOUT_SECONDS,
  DEFAULT_INTERVAL_MINUTES,
  listMarketplaces,
  lookupMarketplace,
  clampIntervalMinutes,
  clampPullTimeoutSeconds,
  sweepDue
} = require('../audibleSync/constants')

/**
 * Per-user two-way Audible listening-progress sync.
 * Playback hooks fail open: a slow or failed Audible call never blocks or jumps playback.
 */
class AudibleSyncManager {
  /**
   * @param {import('./PlaybackSessionManager')} playbackSessionManager
   * @param {AudibleClient} [client]
   */
  constructor(playbackSessionManager, client = null) {
    this.playbackSessionManager = playbackSessionManager
    this.client = client || new AudibleClient()
    /** @type {Buffer|null} */
    this.key = null
    this.items = new Map()
    this.pulls = new Map()
    this.syncing = new Set()
    this.userChains = new Map()
    this.inflight = 0
    this.waiters = []
    this.timer = null
    this.stopped = false
  }

  /**
   * @param {string} secret server token secret
   * @param {{ schedule?: boolean }} [options]
   */
  init(secret, options = {}) {
    this.key = deriveKey(secret)
    if (options.schedule !== false) this.startScheduler()
  }

  startScheduler() {
    if (this.timer) return
    this.stopped = false
    this.timer = setInterval(() => {
      this.runDue().catch((error) => {
        if (!this.stopped) Logger.error(`[AudibleSync] scheduled sweep failed: ${error.message}`)
      })
    }, SCHEDULE_EVERY_MS)
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  now() {
    return this.client.now().getTime()
  }

  /**
   * @param {import('../models/User')} user
   */
  async status(user) {
    this.assertReady()
    const account = await AudibleAccount.loadPlain(user.id, this.key)
    return this.statusFrom(account)
  }

  statusFrom(account) {
    const status = {
      connected: false,
      enabled: false,
      intervalMinutes: DEFAULT_INTERVAL_MINUTES,
      pullTimeoutSeconds: DEFAULT_PULL_TIMEOUT_SECONDS,
      lastSyncAt: null,
      lastResult: null,
      marketplaces: listMarketplaces()
    }
    if (!account) return status
    status.connected = true
    status.marketplace = account.marketplace
    status.enabled = account.enabled
    status.intervalMinutes = account.intervalMinutes
    status.pullTimeoutSeconds = account.pullTimeoutSeconds || DEFAULT_PULL_TIMEOUT_SECONDS
    status.lastSyncAt = account.lastSyncAt || null
    if (account.lastResult && (account.lastResult.at || account.lastResult.error)) status.lastResult = publicResult(account.lastResult)
    return status
  }

  /**
   * @param {import('../models/User')} user
   * @param {string} marketplace
   */
  async connect(user, marketplace) {
    this.assertReady()
    const market = lookupMarketplace(marketplace)
    const serial = randomSerial()
    const verifier = newVerifier()
    const expiresAt = this.now() + PENDING_TTL_MS
    await AudiblePendingLogin.put(user.id, { marketplace: market.code, serial, verifier }, expiresAt, this.key)
    return {
      loginUrl: oauthUrl(market, serial, verifier),
      expiresAt
    }
  }

  /**
   * @param {import('../models/User')} user
   * @param {string} redirectUrl
   */
  async complete(user, redirectUrl) {
    this.assertReady()
    const code = authorizationCode(redirectUrl)
    const pending = await AudiblePendingLogin.take(user.id, this.now(), this.key)
    const market = lookupMarketplace(pending.marketplace)
    let credentials
    try {
      credentials = await this.client.register(market, code, pending.verifier, pending.serial)
    } catch (error) {
      Logger.error(`[AudibleSync] device registration failed for user ${user.id}: ${error.message}`)
      const wrapped = new Error('Unable to register the Audible device')
      wrapped.statusCode = 500
      throw wrapped
    }
    const existing = await AudibleAccount.loadPlain(user.id, this.key)
    const account = {
      userId: user.id,
      marketplace: market.code,
      enabled: existing ? existing.enabled : true,
      intervalMinutes: existing ? existing.intervalMinutes : DEFAULT_INTERVAL_MINUTES,
      pullTimeoutSeconds: existing ? existing.pullTimeoutSeconds : DEFAULT_PULL_TIMEOUT_SECONDS,
      lastSyncAt: existing ? existing.lastSyncAt : 0,
      lastResult: existing ? existing.lastResult : null,
      credentials
    }
    await AudibleAccount.savePlain(account, this.key)
    if (!existing && account.enabled) this.startInitialSync(user)
    return this.statusFrom(account)
  }

  /**
   * @param {import('../models/User')} user
   * @param {{ enabled?: boolean, intervalMinutes?: number, pullTimeoutSeconds?: number }} patch
   */
  async updateSettings(user, patch) {
    this.assertReady()
    const account = await this.requireAccount(user.id)
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') {
        const error = new Error('enabled must be a boolean')
        error.statusCode = 400
        throw error
      }
      account.enabled = patch.enabled
    }
    if (patch.intervalMinutes !== undefined) account.intervalMinutes = clampIntervalMinutes(patch.intervalMinutes)
    if (patch.pullTimeoutSeconds !== undefined) account.pullTimeoutSeconds = clampPullTimeoutSeconds(patch.pullTimeoutSeconds)
    await AudibleAccount.savePlain(account, this.key)
    return this.statusFrom(account)
  }

  /**
   * @param {import('../models/User')} user
   */
  async syncNow(user) {
    this.assertReady()
    await this.requireAccount(user.id)
    try {
      return publicResult(await this.syncLocked(user))
    } catch (error) {
      if (String(error.message).includes('already running')) {
        const conflict = new Error('Audible sync already running')
        conflict.statusCode = 409
        throw conflict
      }
      Logger.error(`[AudibleSync] manual sync failed for user ${user.id}: ${error.message}`)
      const wrapped = new Error('Audible sync failed')
      wrapped.statusCode = 500
      throw wrapped
    }
  }

  /**
   * Deregister the virtual device when possible, then wipe credentials and cache.
   * @param {import('../models/User')} user
   */
  async disconnect(user) {
    this.assertReady()
    const account = await AudibleAccount.loadPlain(user.id, this.key)
    if (account) {
      try {
        const market = lookupMarketplace(account.marketplace)
        const credentials = await this.client.ensureFresh(market, account.credentials)
        await this.client.deregister(market, credentials.accessToken)
      } catch (error) {
        Logger.info(`[AudibleSync] device deregister skipped for user ${user.id}: ${error.message}`)
      }
    }
    await AudibleAccount.destroy({ where: { userId: user.id } })
    await AudiblePendingLogin.destroy({ where: { userId: user.id } })
    await AudibleAcr.removeForUser(user.id)
    this.forgetUser(user.id)
    return this.statusFrom(null)
  }

  /**
   * Open / progress / play pull. Waits at most the user's pull timeout and never throws.
   * @param {import('../models/User')} user
   * @param {import('../models/LibraryItem')} libraryItem
   */
  async pullForRequest(user, libraryItem) {
    try {
      if (!this.key || !user || !libraryItem?.isBook || libraryItem.isMissing) return
      const account = await AudibleAccount.loadPlain(user.id, this.key)
      if (!account?.enabled) return
      const asin = itemAsin(describeItem(libraryItem))
      if (!asin) return
      if (!this.claimPull(user.id, asin)) return
      const timeoutMs = (account.pullTimeoutSeconds || DEFAULT_PULL_TIMEOUT_SECONDS) * 1000
      await this.runWithTimeout(timeoutMs, (signal) => this.withUserLock(user.id, () => this.syncItem(user, libraryItem, signal)))
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return
      Logger.info(`[AudibleSync] item pull skipped for user ${user?.id}: ${error.message}`)
    }
  }

  /**
   * Pull one library item by id. Used by GET /api/me/progress/:id.
   * @param {import('../models/User')} user
   * @param {string} libraryItemId
   */
  async pullByLibraryItemId(user, libraryItemId) {
    try {
      if (!this.key || !user || !libraryItemId) return
      const existing = await Database.libraryItemModel.findByPk(libraryItemId, { attributes: ['id', 'mediaType'] })
      if (!existing || existing.mediaType !== 'book') return
      const libraryItem = await Database.libraryItemModel.getExpandedById(libraryItemId)
      if (!libraryItem?.media || !user.checkCanAccessLibraryItem(libraryItem)) return
      await this.pullForRequest(user, libraryItem)
    } catch (error) {
      Logger.info(`[AudibleSync] progress pull skipped for user ${user?.id}: ${error.message}`)
    }
  }

  /**
   * Queue a push. Playback ticks are throttled; flush sends immediately when the
   * position moved by at least 5 seconds. Returns without waiting.
   * @param {string} userId
   * @param {string} libraryItemId
   * @param {string|null|undefined} episodeId
   * @param {boolean} flush
   */
  pushItem(userId, libraryItemId, episodeId, flush) {
    if (!this.key || !userId || !libraryItemId || episodeId) return
    this.track(
      this.pushItemNow(userId, libraryItemId, flush).catch((error) => {
        if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return
        Logger.info(`[AudibleSync] item push skipped for user ${userId}: ${error.message}`)
      })
    )
  }

  async drain() {
    while (this.inflight > 0) {
      await new Promise((resolve) => this.waiters.push(resolve))
    }
  }

  assertReady() {
    if (!this.key) {
      const error = new Error('Audible sync is not available')
      error.statusCode = 500
      throw error
    }
  }

  async requireAccount(userId) {
    const account = await AudibleAccount.loadPlain(userId, this.key)
    if (!account) {
      const error = new Error('Audible is not connected')
      error.statusCode = 400
      throw error
    }
    return account
  }

  startInitialSync(user) {
    this.track(
      (async () => {
        try {
          await this.syncLocked(user)
        } catch (error) {
          if (!String(error.message).includes('already running')) {
            Logger.info(`[AudibleSync] initial sync skipped for user ${user.id}: ${error.message}`)
          }
        }
      })()
    )
  }

  async runDue() {
    if (!this.key || this.stopped) return
    const accounts = await AudibleAccount.listSweepAccounts(this.key)
    const now = this.now()
    for (const account of accounts) {
      if (this.stopped) return
      if (!sweepDue(account, now)) continue
      const user = await this.loadUser(account.userId)
      if (!user) continue
      try {
        await this.syncLocked(user)
      } catch (error) {
        if (!String(error.message).includes('already running')) {
          Logger.error(`[AudibleSync] scheduled sync failed for user ${account.userId}: ${error.message}`)
        }
      }
    }
  }

  /**
   * @param {import('../models/User')} user
   */
  async syncLocked(user) {
    if (this.syncing.has(user.id)) throw new Error('Audible sync already running')
    this.syncing.add(user.id)
    try {
      return await this.withUserLock(user.id, () => this.syncUser(user))
    } finally {
      this.syncing.delete(user.id)
    }
  }

  /**
   * @param {import('../models/User')} user
   */
  async syncUser(user) {
    const result = emptyResult(this.now())
    const account = await this.requireAccount(user.id)
    const market = lookupMarketplace(account.marketplace)
    const books = await this.accessibleBooks(user)
    /** @type {Map<string, object[]>} */
    const byAsin = new Map()
    const asins = []
    for (const book of books) {
      const asin = itemAsin(book)
      if (!asin) {
        result.unmatched++
        continue
      }
      if (!byAsin.has(asin)) {
        byAsin.set(asin, [])
        asins.push(asin)
      }
      byAsin.get(asin).push(book)
    }
    let cred = account.credentials
    let positions = {}
    try {
      const fetched = await this.client.lastPositions(market, cred, asins)
      positions = fetched.positions
      cred = fetched.credentials
    } catch (error) {
      result.error = 'Audible last-positions request failed'
      account.credentials = cred
      await this.persistSync(account, result)
      throw error
    }
    let libraryAcrs = new Map()
    try {
      const library = await this.client.libraryAcrs(market, cred)
      libraryAcrs = library.acrs
      cred = library.credentials
      for (const [asin, acr] of libraryAcrs) await AudibleAcr.put(user.id, asin, acr)
    } catch (error) {
      Logger.info(`[AudibleSync] library ACR lookup skipped for user ${user.id}: ${error.message}`)
    }
    account.credentials = cred
    let changed = false
    for (const asin of asins) {
      let audible = positions[asin]
      let hasAudible = !!audible
      if (hasAudible && audible.status && audible.status.toLowerCase() !== 'exists') hasAudible = false
      if (hasAudible && audible.acr) await AudibleAcr.put(user.id, asin, audible.acr)
      if (!audible) audible = { asin, positionMs: 0, lastUpdated: 0, status: '', acr: '' }
      if (!audible.acr && libraryAcrs.get(asin)) audible = { ...audible, acr: libraryAcrs.get(asin) }
      for (const book of byAsin.get(asin)) {
        const outcome = await this.applyBook(user, account, market, book, asin, audible, hasAudible, cred)
        cred = outcome.credentials
        account.credentials = cred
        result[outcome.action]++
        if (outcome.action === 'pulled') changed = true
      }
    }
    await this.persistSync(account, result)
    if (changed) this.notify(user)
    return result
  }

  async applyBook(user, account, market, book, asin, audible, hasAudible, credentials) {
    const local = await Database.mediaProgressModel.findOne({
      where: { userId: user.id, mediaItemId: book.mediaId, mediaItemType: 'book' }
    })
    const hasLocal = !!local
    const localPosMs = hasLocal ? Math.round(Number(local.currentTime) * 1000) : 0
    const localMs = hasLocal ? timeMs(local.updatedAt) : 0
    const audiblePosMs = hasAudible ? audible.positionMs : 0
    const audibleMs = hasAudible ? audible.lastUpdated : 0
    const decision = resolveConflict(localMs, audibleMs, localPosMs, audiblePosMs, hasLocal, hasAudible)
    if (decision === 'skip') return { action: 'skipped', credentials }
    if (decision === 'pull') {
      if (this.hasOpenSession(user.id, book.itemId)) return { action: 'skipped', credentials }
      try {
        await this.applyPull(user, book, audible)
        this.remember(user.id, book.itemId, audiblePosMs, false)
        return { action: 'pulled', credentials }
      } catch (error) {
        Logger.error(`[AudibleSync] pull failed for user ${user.id} item ${book.itemId}: ${error.message}`)
        return { action: 'failed', credentials }
      }
    }
    const pushed = await this.pushLocked(user, account, market, book, asin, audible, localPosMs, credentials, local)
    return pushed
  }

  async syncItem(user, libraryItem, signal) {
    const account = await AudibleAccount.loadPlain(user.id, this.key)
    if (!account?.enabled) return
    if (!user.checkCanAccessLibraryItem(libraryItem)) return
    const book = describeItem(libraryItem)
    const asin = itemAsin(book)
    if (!asin) return
    throwIfAborted(signal)
    const market = lookupMarketplace(account.marketplace)
    let cred = account.credentials
    let positions
    try {
      const fetched = await this.client.lastPositions(market, cred, [asin], signal)
      positions = fetched.positions
      cred = fetched.credentials
    } catch (error) {
      account.credentials = cred
      await AudibleAccount.savePlain(account, this.key)
      throw error
    }
    account.credentials = cred
    await AudibleAccount.savePlain(account, this.key)
    let audible = positions[asin]
    let hasAudible = !!audible
    if (hasAudible && audible.status && audible.status.toLowerCase() !== 'exists') hasAudible = false
    if (hasAudible && audible.acr) await AudibleAcr.put(user.id, asin, audible.acr)
    if (!audible) audible = { asin, positionMs: 0, lastUpdated: 0, status: '', acr: '' }
    throwIfAborted(signal)
    const local = user.mediaProgresses?.find((progress) => progress.mediaItemId === book.mediaId && progress.mediaItemType === 'book') || (await Database.mediaProgressModel.findOne({ where: { userId: user.id, mediaItemId: book.mediaId, mediaItemType: 'book' } }))
    const hasLocal = !!local
    const localPosMs = hasLocal ? Math.round(Number(local.currentTime) * 1000) : 0
    const localMs = hasLocal ? timeMs(local.updatedAt) : 0
    const audiblePosMs = hasAudible ? audible.positionMs : 0
    const audibleMs = hasAudible ? audible.lastUpdated : 0
    const decision = resolveConflict(localMs, audibleMs, localPosMs, audiblePosMs, hasLocal, hasAudible)
    if (decision === 'pull') {
      if (this.hasOpenSession(user.id, book.itemId)) return
      throwIfAborted(signal)
      await this.applyPull(user, book, audible)
      this.remember(user.id, book.itemId, audiblePosMs, false)
      this.notify(user)
      return
    }
    if (decision === 'push') {
      throwIfAborted(signal)
      await this.pushLocked(user, account, market, book, asin, audible, localPosMs, cred, local, signal)
      return
    }
    this.remember(user.id, book.itemId, hasAudible ? audiblePosMs : localPosMs, false)
  }

  async pushItemNow(userId, libraryItemId, flush) {
    const user = await this.loadUser(userId)
    if (!user) return
    const libraryItem = await Database.libraryItemModel.getExpandedById(libraryItemId)
    if (!libraryItem?.isBook || libraryItem.isMissing) return
    if (!user.checkCanAccessLibraryItem(libraryItem)) return
    const book = describeItem(libraryItem)
    const local = user.mediaProgresses.find((progress) => progress.mediaItemId === book.mediaId && progress.mediaItemType === 'book')
    if (!local) return
    const posMs = Math.round(Number(local.currentTime) * 1000)
    if (!this.allowPush(userId, libraryItemId, posMs, flush)) return
    try {
        const outcome = await this.withUserLock(userId, async () => {
          const account = await AudibleAccount.loadPlain(userId, this.key)
          if (!account?.enabled) return null
          const asin = itemAsin(book)
          if (!asin) return null
          const market = lookupMarketplace(account.marketplace)
          let audible = { asin, acr: '', positionMs: 0, lastUpdated: 0, status: '' }
          let cred = account.credentials
          const acr = await AudibleAcr.cached(userId, asin)
          if (!acr) {
            const positions = await this.client.lastPositions(market, cred, [asin])
            cred = positions.credentials
            audible = positions.positions[asin] || audible
          } else {
            audible = { ...audible, acr }
          }
          account.credentials = cred
          return this.pushLocked(user, account, market, book, asin, audible, posMs, cred, local)
        })
        if (!outcome || outcome.action !== 'pushed') this.releasePushReservation(userId, libraryItemId)
    } catch (error) {
      this.releasePushReservation(userId, libraryItemId)
      throw error
    }
  }

  async pushLocked(user, account, market, book, asin, audible, posMs, credentials, local, signal) {
    if (!local) return { action: 'skipped', credentials }
    let cred = credentials
    let acr = audible?.acr || ''
    if (!acr) acr = await AudibleAcr.cached(user.id, asin)
    if (!acr) {
      try {
        const library = await this.client.libraryItemAcr(market, cred, asin, signal)
        cred = library.credentials
        acr = library.acr || ''
        if (acr) await AudibleAcr.put(user.id, asin, acr)
      } catch (error) {
        Logger.info(`[AudibleSync] library ACR skipped for ${asin}: ${error.message}`)
      }
    }
    if (!acr) {
      try {
        const license = await this.client.licenseAcr(market, cred, asin, signal)
        cred = license.credentials
        acr = license.acr || ''
        if (acr) await AudibleAcr.put(user.id, asin, acr)
      } catch (error) {
        Logger.info(`[AudibleSync] license ACR skipped for ${asin}: ${error.message}`)
      }
    }
    account.credentials = cred
    if (!acr) {
      await AudibleAccount.savePlain(account, this.key)
      return { action: 'skipped', credentials: cred }
    }
    try {
      const pushed = await this.client.putPosition(market, cred, asin, acr, posMs, signal)
      cred = pushed.credentials
      account.credentials = cred
      await AudibleAccount.savePlain(account, this.key)
      this.remember(user.id, book.itemId, posMs, true)
      return { action: 'pushed', credentials: cred }
    } catch (error) {
      account.credentials = cred
      await AudibleAccount.savePlain(account, this.key)
      Logger.error(`[AudibleSync] push failed for user ${user.id} asin ${asin}: ${error.message}`)
      return { action: 'failed', credentials: cred }
    }
  }

  async applyPull(user, book, position) {
    const current = position.positionMs / 1000
    const duration = Number(book.duration) || 0
    const progress = duration > 0 ? Math.min(1, Math.max(0, current / duration)) : 0
    const finished = duration > 0 && duration - current < FINISH_SLACK_SEC
    if (!user.mediaProgresses) user.mediaProgresses = []
    const payload = {
      libraryItemId: book.itemId,
      duration,
      currentTime: current,
      progress,
      lastUpdate: position.lastUpdated || undefined,
      markAsFinishedTimeRemaining: FINISH_SLACK_SEC
    }
    // Omit isFinished:false. Passing false through the progress model resets currentTime.
    if (finished) payload.isFinished = true
    const response = await user.createUpdateMediaProgressFromPayload(payload)
    if (response?.error) throw new Error(response.error)
    if (position.lastUpdated && response?.mediaProgress) {
      await stampUpdatedAt(response.mediaProgress, position.lastUpdated)
      const index = user.mediaProgresses.findIndex((entry) => entry.id === response.mediaProgress.id)
      if (index >= 0) user.mediaProgresses[index] = response.mediaProgress
      else user.mediaProgresses.push(response.mediaProgress)
    }
    this.notify(user)
  }

  async persistSync(account, result) {
    account.lastSyncAt = result.at
    account.lastResult = result
    await AudibleAccount.savePlain(account, this.key)
  }

  async accessibleBooks(user) {
    const items = await Database.libraryItemModel.findAll({
      where: {
        mediaType: 'book',
        [Op.or]: [{ isMissing: false }, { isMissing: null }]
      },
      include: [{ model: Database.bookModel, required: true }]
    })
    const books = []
    for (const item of items) {
      if (item.isMissing) continue
      if (!item.media && item.book) item.media = item.book
      if (!item.media) continue
      if (!user.checkCanAccessLibraryItem(item)) continue
      books.push(describeItem(item))
    }
    return books
  }

  async loadUser(userId) {
    const user = await Database.userModel.findByPk(userId, {
      include: Database.mediaProgressModel
    })
    if (!user?.isActive) return null
    if (!user.mediaProgresses) user.mediaProgresses = []
    return user
  }

  notify(user) {
    try {
      SocketAuthority.clientEmitter(user.id, 'user_updated', user.toOldJSONForBrowser())
    } catch (error) {
      Logger.debug(`[AudibleSync] progress notification skipped: ${error.message}`)
    }
  }

  hasOpenSession(userId, libraryItemId) {
    const sessions = this.playbackSessionManager?.sessions || []
    return sessions.some((session) => session.userId === userId && session.libraryItemId === libraryItemId && !session.episodeId)
  }

  claimPull(userId, asin) {
    const key = `${userId}:${asin}`
    const now = this.now()
    const last = this.pulls.get(key) || 0
    if (last && now - last < PULL_COOLDOWN_MS) return false
    this.pulls.set(key, now)
    return true
  }

  allowPush(userId, itemId, posMs, flush) {
    const state = this.itemState(userId, itemId)
    const moved = !state.haveSynced || Math.abs(posMs - state.lastPosMs) >= DEADBAND_MS
    if (!moved) return false
    if (!flush && state.lastPush && this.now() - state.lastPush < PUSH_INTERVAL_MS) return false
    if (!flush) {
      state.lastPush = this.now()
      state.reserved = true
    }
    return true
  }

  releasePushReservation(userId, itemId) {
    const state = this.items.get(`${userId}:${itemId}`)
    if (state?.reserved) {
      state.lastPush = 0
      state.reserved = false
    }
  }

  remember(userId, itemId, posMs, pushed) {
    const state = this.itemState(userId, itemId)
    state.lastPosMs = posMs
    state.haveSynced = true
    state.reserved = false
    if (pushed) state.lastPush = this.now()
  }

  itemState(userId, itemId) {
    const key = `${userId}:${itemId}`
    let state = this.items.get(key)
    if (!state) {
      state = { lastPull: 0, lastPush: 0, lastPosMs: 0, haveSynced: false, reserved: false }
      this.items.set(key, state)
    }
    return state
  }

  forgetUser(userId) {
    for (const key of [...this.items.keys(), ...this.pulls.keys()]) {
      if (key.startsWith(`${userId}:`)) {
        this.items.delete(key)
        this.pulls.delete(key)
      }
    }
  }

  withUserLock(userId, fn) {
    const previous = this.userChains.get(userId) || Promise.resolve()
    const run = previous.catch(() => {}).then(() => fn())
    this.userChains.set(userId, run)
    return run
  }

  runWithTimeout(ms, fn) {
    const controller = new AbortController()
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        const error = new Error('Audible pull timed out')
        error.name = 'AbortError'
        reject(error)
      }, ms)
    })
    const work = fn(controller.signal)
    // The request keeps running until abort is observed. Swallow that late rejection
    // so a timeout that already failed open does not surface as unhandled.
    work.catch(() => {})
    return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
  }

  track(promise) {
    this.inflight++
    promise.finally(() => {
      this.inflight--
      if (this.inflight === 0) {
        const waiters = this.waiters
        this.waiters = []
        waiters.forEach((resolve) => resolve())
      }
    })
  }
}

function describeItem(libraryItem) {
  const media = libraryItem.media || libraryItem.book || {}
  return {
    itemId: libraryItem.id,
    mediaId: media.id || libraryItem.mediaId,
    libraryId: libraryItem.libraryId,
    path: libraryItem.path,
    relPath: libraryItem.relPath,
    asin: media.asin || media.metadata?.asin,
    duration: media.duration,
    explicit: media.explicit,
    tags: media.tags
  }
}

function emptyResult(at) {
  return { pulled: 0, pushed: 0, skipped: 0, unmatched: 0, failed: 0, error: '', at }
}

function publicResult(result) {
  if (!result) return null
  return {
    pulled: result.pulled || 0,
    pushed: result.pushed || 0,
    skipped: result.skipped || 0,
    unmatched: result.unmatched || 0,
    failed: result.failed || 0,
    error: result.error || undefined,
    at: result.at || undefined
  }
}

async function stampUpdatedAt(mediaProgress, lastUpdateMs) {
  if (!lastUpdateMs) return
  const updatedAt = new Date(lastUpdateMs)
  if (Number.isNaN(updatedAt.valueOf())) return
  if (Math.abs(timeMs(mediaProgress.updatedAt) - lastUpdateMs) < 1000) return
  await mediaProgress.sequelize.query('UPDATE "mediaProgresses" SET "updatedAt" = :updatedAt WHERE "id" = :id', {
    replacements: { updatedAt, id: mediaProgress.id }
  })
  await mediaProgress.reload()
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const error = new Error('Audible pull timed out')
    error.name = 'AbortError'
    throw error
  }
}

module.exports = AudibleSyncManager
module.exports.sweepDue = sweepDue
module.exports.emptyResult = emptyResult
