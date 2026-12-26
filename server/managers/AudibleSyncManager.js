const { Op } = require('sequelize')
const Logger = require('../Logger')
const Database = require('../Database')
const SocketAuthority = require('../SocketAuthority')
const AudibleUserSettings = require('../models/AudibleUserSettings')
const AudibleAccount = require('../models/AudibleAccount')
const AudiblePendingLogin = require('../models/AudiblePendingLogin')
const AudibleAcr = require('../models/AudibleAcr')
const { AudibleClient } = require('../audibleSync/client')
const { deriveKey } = require('../audibleSync/crypto')
const { randomSerial, newVerifier, oauthUrl, authorizationCode } = require('../audibleSync/oauth')
const { itemAsin, resolveConflict, timeMs } = require('../audibleSync/conflict')
const { ensureAudibleSchema } = require('../migrations/v3.0.0-audible-progress-sync')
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
 * Per-user two-way Audible listening-progress sync across one or more linked accounts.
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
  async init(secret, options = {}) {
    this.key = deriveKey(secret)
    if (Database.sequelize) {
      await ensureAudibleSchema(Database.sequelize.getQueryInterface(), Logger)
    }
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
    const settings = await AudibleUserSettings.loadOrDefault(user.id)
    const accounts = await AudibleAccount.listPlain(user.id, this.key)
    return this.statusFrom(settings, accounts)
  }

  statusFrom(settings, accounts) {
    const linked = accounts || []
    const status = {
      connected: linked.length > 0,
      enabled: linked.length > 0 && !!settings.enabled,
      intervalMinutes: settings.intervalMinutes ?? DEFAULT_INTERVAL_MINUTES,
      pullTimeoutSeconds: settings.pullTimeoutSeconds || DEFAULT_PULL_TIMEOUT_SECONDS,
      lastSyncAt: settings.lastSyncAt || null,
      lastResult: null,
      accounts: linked.map(publicAccount),
      marketplaces: listMarketplaces()
    }
    if (settings.lastResult && (settings.lastResult.at || settings.lastResult.error)) status.lastResult = publicResult(settings.lastResult)
    return status
  }

  /**
   * @param {import('../models/User')} user
   * @param {string} marketplace
   * @param {string} [label]
   */
  async connect(user, marketplace, label) {
    this.assertReady()
    const market = lookupMarketplace(marketplace)
    const serial = randomSerial()
    const verifier = newVerifier()
    const expiresAt = this.now() + PENDING_TTL_MS
    const pendingLabel = normalizeLabel(label, market.code, false)
    await AudiblePendingLogin.put(user.id, { marketplace: market.code, serial, verifier, label: pendingLabel }, expiresAt, this.key)
    return {
      loginUrl: oauthUrl(market, serial, verifier),
      expiresAt
    }
  }

  /**
   * Register a new linked account. Existing accounts are left in place.
   * @param {import('../models/User')} user
   * @param {string} redirectUrl
   * @param {string} [label]
   */
  async complete(user, redirectUrl, label) {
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
    const settings = await AudibleUserSettings.loadOrDefault(user.id)
    await AudibleUserSettings.save(settings)
    const accountLabel = normalizeLabel(label || pending.label, market.code, true)
    const created = await AudibleAccount.savePlain(
      {
        userId: user.id,
        label: accountLabel,
        marketplace: market.code,
        enabled: true,
        lastSyncAt: 0,
        lastResult: null,
        credentials
      },
      this.key
    )
    if (settings.enabled) this.startInitialSync(user, created.id)
    return this.status(user)
  }

  /**
   * @param {import('../models/User')} user
   * @param {{ enabled?: boolean, intervalMinutes?: number, pullTimeoutSeconds?: number }} patch
   */
  async updateSettings(user, patch) {
    this.assertReady()
    await this.requireConnected(user.id)
    const settings = await AudibleUserSettings.loadOrDefault(user.id)
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') {
        const error = new Error('enabled must be a boolean')
        error.statusCode = 400
        throw error
      }
      settings.enabled = patch.enabled
    }
    if (patch.intervalMinutes !== undefined) settings.intervalMinutes = clampIntervalMinutes(patch.intervalMinutes)
    if (patch.pullTimeoutSeconds !== undefined) settings.pullTimeoutSeconds = clampPullTimeoutSeconds(patch.pullTimeoutSeconds)
    await AudibleUserSettings.save(settings)
    return this.status(user)
  }

  /**
   * @param {import('../models/User')} user
   * @param {string} accountId
   * @param {{ label?: string, enabled?: boolean }} patch
   */
  async updateAccount(user, accountId, patch) {
    this.assertReady()
    const account = await this.requireOwnedAccount(user.id, accountId)
    if (patch.label !== undefined) account.label = normalizeLabel(patch.label, account.marketplace, true)
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') {
        const error = new Error('enabled must be a boolean')
        error.statusCode = 400
        throw error
      }
      account.enabled = patch.enabled
    }
    await AudibleAccount.savePlain(account, this.key)
    return this.status(user)
  }

  /**
   * @param {import('../models/User')} user
   * @param {string} [accountId]
   */
  async syncNow(user, accountId) {
    this.assertReady()
    await this.requireConnected(user.id)
    if (accountId) await this.requireOwnedAccount(user.id, accountId)
    try {
      return publicResult(await this.syncLocked(user, accountId || null))
    } catch (error) {
      if (String(error.message).includes('already running')) {
        const conflict = new Error('Audible sync already running')
        conflict.statusCode = 409
        throw conflict
      }
      if (error.statusCode) throw error
      Logger.error(`[AudibleSync] manual sync failed for user ${user.id}: ${error.message}`)
      const wrapped = new Error('Audible sync failed')
      wrapped.statusCode = 500
      throw wrapped
    }
  }

  /**
   * Deregister and delete one linked account owned by this user.
   * @param {import('../models/User')} user
   * @param {string} accountId
   */
  async disconnectAccount(user, accountId) {
    this.assertReady()
    const account = await this.requireOwnedAccount(user.id, accountId)
    await this.deregisterAccount(account)
    await AudibleAcr.removeForAccount(account.id)
    await AudibleAccount.destroy({ where: { id: account.id, userId: user.id } })
    const remaining = await AudibleAccount.count({ where: { userId: user.id } })
    if (!remaining) {
      await AudiblePendingLogin.destroy({ where: { userId: user.id } })
      await AudibleUserSettings.destroy({ where: { userId: user.id } })
      this.forgetUser(user.id)
    }
    return this.status(user)
  }

  /**
   * Deregister and delete every linked account for this user.
   * @param {import('../models/User')} user
   */
  async disconnect(user) {
    this.assertReady()
    const accounts = await AudibleAccount.listPlain(user.id, this.key)
    for (const account of accounts) {
      await this.deregisterAccount(account)
      await AudibleAcr.removeForAccount(account.id)
    }
    await AudibleAccount.destroy({ where: { userId: user.id } })
    await AudiblePendingLogin.destroy({ where: { userId: user.id } })
    await AudibleUserSettings.destroy({ where: { userId: user.id } })
    this.forgetUser(user.id)
    return this.status(user)
  }

  /**
   * Open / progress / play pull. Waits at most the user's pull timeout and never throws.
   * @param {import('../models/User')} user
   * @param {import('../models/LibraryItem')} libraryItem
   */
  async pullForRequest(user, libraryItem) {
    try {
      if (!this.key || !user || !libraryItem?.isBook || libraryItem.isMissing) return
      const settings = await AudibleUserSettings.loadOrDefault(user.id)
      if (!settings.enabled) return
      const accounts = (await AudibleAccount.listPlain(user.id, this.key)).filter((account) => account.enabled)
      if (!accounts.length) return
      const asin = itemAsin(describeItem(libraryItem))
      if (!asin) return
      if (!this.claimPull(user.id, asin)) return
      const timeoutMs = (settings.pullTimeoutSeconds || DEFAULT_PULL_TIMEOUT_SECONDS) * 1000
      await this.runWithTimeout(timeoutMs, (signal) => this.withUserLock(user.id, () => this.syncItem(user, libraryItem, accounts, signal)))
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

  async requireConnected(userId) {
    const count = await AudibleAccount.count({ where: { userId } })
    if (!count) {
      const error = new Error('Audible is not connected')
      error.statusCode = 400
      throw error
    }
  }

  async requireOwnedAccount(userId, accountId) {
    const account = await AudibleAccount.loadOwned(userId, accountId, this.key)
    if (!account) {
      const error = new Error('Audible account not found')
      error.statusCode = 404
      throw error
    }
    return account
  }

  async deregisterAccount(account) {
    try {
      const market = lookupMarketplace(account.marketplace)
      const credentials = await this.client.ensureFresh(market, account.credentials)
      await this.client.deregister(market, credentials.accessToken)
    } catch (error) {
      Logger.info(`[AudibleSync] device deregister skipped for account ${account.id}: ${error.message}`)
    }
  }

  startInitialSync(user, accountId) {
    this.track(
      (async () => {
        try {
          await this.syncLocked(user, accountId)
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
    const users = await AudibleUserSettings.listSweepUsers()
    const now = this.now()
    for (const settings of users) {
      if (this.stopped) return
      if (!sweepDue(settings, now)) continue
      const user = await this.loadUser(settings.userId)
      if (!user) continue
      try {
        await this.syncLocked(user, null)
      } catch (error) {
        if (!String(error.message).includes('already running')) {
          Logger.error(`[AudibleSync] scheduled sync failed for user ${settings.userId}: ${error.message}`)
        }
      }
    }
  }

  /**
   * @param {import('../models/User')} user
   * @param {string|null} accountId
   */
  async syncLocked(user, accountId) {
    if (this.syncing.has(user.id)) throw new Error('Audible sync already running')
    this.syncing.add(user.id)
    try {
      return await this.withUserLock(user.id, () => this.syncUser(user, accountId))
    } finally {
      this.syncing.delete(user.id)
    }
  }

  /**
   * @param {import('../models/User')} user
   * @param {string|null} accountId
   */
  async syncUser(user, accountId) {
    const result = emptyResult(this.now())
    let accounts = await AudibleAccount.listPlain(user.id, this.key)
    if (accountId) accounts = accounts.filter((account) => account.id === accountId)
    else accounts = accounts.filter((account) => account.enabled)
    if (!accounts.length) {
      const error = new Error('Audible is not connected')
      error.statusCode = 400
      throw error
    }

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

    /** @type {Map<string, { account: object, positions: Record<string, object> }>} */
    const fetched = new Map()
    for (const account of accounts) {
      const market = lookupMarketplace(account.marketplace)
      let cred = account.credentials
      try {
        const positions = await this.client.lastPositions(market, cred, asins)
        cred = positions.credentials
        for (const position of Object.values(positions.positions)) {
          if (position.acr) await AudibleAcr.put(account.id, position.asin, position.acr)
        }
        try {
          const library = await this.client.libraryAcrs(market, cred)
          cred = library.credentials
          for (const [asin, acr] of library.acrs) await AudibleAcr.put(account.id, asin, acr)
        } catch (error) {
          Logger.info(`[AudibleSync] library ACR lookup skipped for account ${account.id}: ${error.message}`)
        }
        account.credentials = cred
        await AudibleAccount.savePlain(account, this.key)
        fetched.set(account.id, { account, positions: positions.positions })
      } catch (error) {
        account.credentials = cred
        await AudibleAccount.savePlain(account, this.key)
        result.failed++
        result.error = result.error || 'Audible last-positions request failed'
        Logger.error(`[AudibleSync] last-positions failed for account ${account.id}: ${error.message}`)
      }
    }

    let changed = false
    for (const asin of asins) {
      const owners = []
      for (const entry of fetched.values()) {
        const position = entry.positions[asin]
        const cached = await AudibleAcr.cached(entry.account.id, asin)
        const owns = !!cached || positionIsPresent(position)
        if (!owns) continue
        owners.push({
          account: entry.account,
          position: positionIsPresent(position) ? position : { asin, positionMs: 0, lastUpdated: 0, status: '', acr: cached },
          hasAudible: positionIsPresent(position)
        })
      }
      for (const book of byAsin.get(asin)) {
        const outcome = await this.applyBookAcrossAccounts(user, book, asin, owners)
        result[outcome]++
        if (outcome === 'pulled') changed = true
      }
    }

    const settings = await AudibleUserSettings.loadOrDefault(user.id)
    settings.lastSyncAt = result.at
    settings.lastResult = result
    await AudibleUserSettings.save(settings)
    for (const account of accounts) {
      account.lastSyncAt = result.at
      account.lastResult = result
      await AudibleAccount.savePlain(account, this.key)
    }
    if (changed) this.notify(user)
    if (result.error && !fetched.size) {
      const error = new Error(result.error)
      throw error
    }
    return result
  }

  async applyBookAcrossAccounts(user, book, asin, owners) {
    const local = await Database.mediaProgressModel.findOne({
      where: { userId: user.id, mediaItemId: book.mediaId, mediaItemType: 'book' }
    })
    const newest = newestOwner(owners)
    const hasLocal = !!local
    const localPosMs = hasLocal ? Math.round(Number(local.currentTime) * 1000) : 0
    const localMs = hasLocal ? timeMs(local.updatedAt) : 0
    const hasAudible = !!newest?.hasAudible
    const audiblePosMs = hasAudible ? newest.position.positionMs : 0
    const audibleMs = hasAudible ? newest.position.lastUpdated : 0
    const decision = resolveConflict(localMs, audibleMs, localPosMs, audiblePosMs, hasLocal, hasAudible)
    if (decision === 'skip') return 'skipped'
    if (decision === 'pull') {
      if (this.hasOpenSession(user.id, book.itemId)) return 'skipped'
      try {
        await this.applyPull(user, book, newest.position)
        this.remember(user.id, book.itemId, audiblePosMs, false)
        await this.pushToOwners(user, book, asin, audiblePosMs, owners, newest.account.id)
        return 'pulled'
      } catch (error) {
        Logger.error(`[AudibleSync] pull failed for user ${user.id} item ${book.itemId}: ${error.message}`)
        return 'failed'
      }
    }
    if (!local) return 'skipped'
    const pushed = await this.pushToOwners(user, book, asin, localPosMs, owners, null)
    return pushed ? 'pushed' : 'skipped'
  }

  async syncItem(user, libraryItem, accounts, signal) {
    if (!user.checkCanAccessLibraryItem(libraryItem)) return
    const book = describeItem(libraryItem)
    const asin = itemAsin(book)
    if (!asin) return
    throwIfAborted(signal)
    const owners = await this.resolveOwners(accounts, asin, signal)
    const newest = newestOwner(owners)
    const local =
      user.mediaProgresses?.find((progress) => progress.mediaItemId === book.mediaId && progress.mediaItemType === 'book') ||
      (await Database.mediaProgressModel.findOne({ where: { userId: user.id, mediaItemId: book.mediaId, mediaItemType: 'book' } }))
    const hasLocal = !!local
    const localPosMs = hasLocal ? Math.round(Number(local.currentTime) * 1000) : 0
    const localMs = hasLocal ? timeMs(local.updatedAt) : 0
    const hasAudible = !!newest?.hasAudible
    const audiblePosMs = hasAudible ? newest.position.positionMs : 0
    const audibleMs = hasAudible ? newest.position.lastUpdated : 0
    const decision = resolveConflict(localMs, audibleMs, localPosMs, audiblePosMs, hasLocal, hasAudible)
    if (decision === 'pull') {
      if (this.hasOpenSession(user.id, book.itemId)) return
      throwIfAborted(signal)
      await this.applyPull(user, book, newest.position)
      this.remember(user.id, book.itemId, audiblePosMs, false)
      this.notify(user)
      return
    }
    if (decision === 'push' && local) {
      throwIfAborted(signal)
      await this.pushToOwners(user, book, asin, localPosMs, owners, null, signal)
      return
    }
    this.remember(user.id, book.itemId, hasAudible ? audiblePosMs : localPosMs, false)
  }

  /**
   * Accounts that own an ASIN. A warm ACR cache is authoritative. If no enabled
   * account has a cached ACR for this ASIN, query each enabled account.
   */
  async resolveOwners(accounts, asin, signal) {
    const cachedIds = new Set(await AudibleAcr.owners(accounts.map((account) => account.id), asin))
    const warm = cachedIds.size > 0
    const owners = []
    for (const account of accounts) {
      if (warm && !cachedIds.has(account.id)) continue
      const market = lookupMarketplace(account.marketplace)
      let cred = account.credentials
      let position = null
      try {
        const fetched = await this.client.lastPositions(market, cred, [asin], signal)
        cred = fetched.credentials
        position = fetched.positions[asin] || null
      } catch (error) {
        account.credentials = cred
        await AudibleAccount.savePlain(account, this.key)
        throw error
      }
      if (position?.acr) await AudibleAcr.put(account.id, asin, position.acr)
      let acr = position?.acr || (await AudibleAcr.cached(account.id, asin))
      if (!warm && !positionIsPresent(position) && !acr) {
        try {
          const library = await this.client.libraryItemAcr(market, cred, asin, signal)
          cred = library.credentials
          acr = library.acr || ''
          if (acr) await AudibleAcr.put(account.id, asin, acr)
        } catch (error) {
          Logger.info(`[AudibleSync] library ACR skipped for ${asin}: ${error.message}`)
        }
      }
      account.credentials = cred
      await AudibleAccount.savePlain(account, this.key)
      if (!positionIsPresent(position) && !acr && !cachedIds.has(account.id)) continue
      owners.push({
        account,
        position: positionIsPresent(position) ? position : { asin, positionMs: 0, lastUpdated: 0, status: '', acr },
        hasAudible: positionIsPresent(position)
      })
    }
    return owners
  }

  async pushItemNow(userId, libraryItemId, flush) {
    const user = await this.loadUser(userId)
    if (!user) return
    const settings = await AudibleUserSettings.loadOrDefault(userId)
    if (!settings.enabled) return
    const libraryItem = await Database.libraryItemModel.getExpandedById(libraryItemId)
    if (!libraryItem?.isBook || libraryItem.isMissing) return
    if (!user.checkCanAccessLibraryItem(libraryItem)) return
    const book = describeItem(libraryItem)
    const local = user.mediaProgresses.find((progress) => progress.mediaItemId === book.mediaId && progress.mediaItemType === 'book')
    if (!local) return
    const posMs = Math.round(Number(local.currentTime) * 1000)
    if (!this.allowPush(userId, libraryItemId, posMs, flush)) return
    try {
      const pushed = await this.withUserLock(userId, async () => {
        const asin = itemAsin(book)
        if (!asin) return false
        const accounts = (await AudibleAccount.listPlain(userId, this.key)).filter((account) => account.enabled)
        const owners = []
        for (const account of accounts) {
          const acr = await AudibleAcr.cached(account.id, asin)
          if (!acr) continue
          owners.push({ account, position: { asin, acr }, hasAudible: false })
        }
        return this.pushToOwners(user, book, asin, posMs, owners, null)
      })
      if (!pushed) this.releasePushReservation(userId, libraryItemId)
    } catch (error) {
      this.releasePushReservation(userId, libraryItemId)
      throw error
    }
  }

  /**
   * Push to each owning account that already has an ACR. Accounts without an ACR are skipped.
   * @returns {Promise<boolean>} true if at least one push succeeded
   */
  async pushToOwners(user, book, asin, posMs, owners, skipAccountId, signal) {
    let pushed = false
    for (const owner of owners) {
      if (skipAccountId && owner.account.id === skipAccountId) continue
      const acr = owner.position?.acr || (await AudibleAcr.cached(owner.account.id, asin))
      if (!acr) continue
      const market = lookupMarketplace(owner.account.marketplace)
      let cred = owner.account.credentials
      try {
        const result = await this.client.putPosition(market, cred, asin, acr, posMs, signal)
        cred = result.credentials
        owner.account.credentials = cred
        await AudibleAccount.savePlain(owner.account, this.key)
        pushed = true
      } catch (error) {
        owner.account.credentials = cred
        await AudibleAccount.savePlain(owner.account, this.key)
        Logger.error(`[AudibleSync] push failed for account ${owner.account.id} asin ${asin}: ${error.message}`)
      }
    }
    if (pushed) this.remember(user.id, book.itemId, posMs, true)
    return pushed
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

function publicAccount(account) {
  const linked = {
    id: account.id,
    label: account.label,
    marketplace: account.marketplace,
    enabled: !!account.enabled,
    lastSyncAt: account.lastSyncAt || null,
    lastResult: null
  }
  if (account.lastResult && (account.lastResult.at || account.lastResult.error)) linked.lastResult = publicResult(account.lastResult)
  return linked
}

function normalizeLabel(label, marketplace, required) {
  if (label == null || String(label).trim() === '') {
    if (!required && (label == null || label === '')) return String(marketplace || '').toUpperCase()
    if (label == null || String(label).trim() === '') {
      if (required && label !== undefined && label !== null && String(label).trim() === '') {
        const error = new Error('label must be a non-empty string')
        error.statusCode = 400
        throw error
      }
      return String(marketplace || '').toUpperCase()
    }
  }
  if (typeof label !== 'string') {
    const error = new Error('label must be a string')
    error.statusCode = 400
    throw error
  }
  const value = label.trim()
  if (!value || value.length > 80) {
    const error = new Error('label must be between 1 and 80 characters')
    error.statusCode = 400
    throw error
  }
  return value
}

function positionIsPresent(position) {
  if (!position) return false
  if (position.status && String(position.status).toLowerCase() !== 'exists') return false
  return true
}

function newestOwner(owners) {
  let best = null
  for (const owner of owners) {
    if (!owner.hasAudible) continue
    if (!best || owner.position.lastUpdated > best.position.lastUpdated) best = owner
  }
  return best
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
