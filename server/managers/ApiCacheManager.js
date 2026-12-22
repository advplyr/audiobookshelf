const { LRUCache } = require('lru-cache')
const Logger = require('../Logger')
const Database = require('../Database')

const PERSONALIZED_URL_PATTERN = /^\/libraries\/[^/]+\/personalized/
const RECENT_EPISODES_URL_PATTERN = /^\/libraries\/[^/]+\/recent-episodes/
const ME_URL_PATTERN = /^\/me(\/|\?|$)/

class ApiCacheManager {
  defaultCacheOptions = { max: 1000, maxSize: 10 * 1000 * 1000, sizeCalculation: (item) => item.body.length + JSON.stringify(item.headers).length }
  defaultTtlOptions = { ttl: 30 * 60 * 1000 }
  highChurnModels = new Set(['session', 'mediaProgress', 'playbackSession', 'device'])
  modelsInvalidatingPersonalized = new Set(['mediaProgress'])
  modelsInvalidatingMe = new Set(['session', 'mediaProgress', 'playbackSession', 'device'])

  constructor(cache = new LRUCache(this.defaultCacheOptions), ttlOptions = this.defaultTtlOptions) {
    this.cache = cache
    this.ttlOptions = ttlOptions
    this.globalVersion = 0
    this.personalizedVersion = 0
    this.meVersion = 0
  }

  init(database = Database) {
    let hooks = ['afterCreate', 'afterUpdate', 'afterDestroy', 'afterBulkCreate', 'afterBulkUpdate', 'afterBulkDestroy', 'afterUpsert']
    hooks.forEach((hook) => database.sequelize.addHook(hook, (model) => this.clear(model, hook)))
  }

  getModelName(model) {
    const target = Array.isArray(model) ? model[0] : model
    // Sequelize instances carry the PascalCase class name (e.g. MediaProgress),
    // while the modelName registered with Sequelize is camelCase (mediaProgress).
    // Prefer the registered singular name so it matches the high-churn sets.
    const singular = target?.constructor?.options?.name?.singular ?? target?.options?.name?.singular ?? target?.model?.options?.name?.singular
    if (typeof singular === 'string' && singular) return singular
    if (typeof target?.constructor?.name === 'string' && target.constructor.name !== 'Object' && target.constructor.name !== 'Function') {
      return target.constructor.name
    }
    if (typeof target?.model?.name === 'string') return target.model.name
    if (typeof target?.name === 'string') return target.name
    return 'unknown'
  }

  getCacheVersion(url) {
    if (PERSONALIZED_URL_PATTERN.test(url) || RECENT_EPISODES_URL_PATTERN.test(url)) {
      return this.globalVersion + this.personalizedVersion
    }
    if (ME_URL_PATTERN.test(url)) {
      return this.globalVersion + this.meVersion
    }
    return this.globalVersion
  }

  clearByUrlPattern(urlPattern) {
    let removed = 0
    for (const key of this.cache.keys()) {
      try {
        const parsed = JSON.parse(key)
        if (typeof parsed?.url === 'string' && urlPattern.test(parsed.url)) {
          if (this.cache.delete(key)) removed++
        }
      } catch {
        if (this.cache.delete(key)) removed++
      }
    }
    return removed
  }

  clearUserProgressSlices(modelName, hook) {
    let removedPersonalized = 0
    let removedRecentEpisodes = 0
    if (this.modelsInvalidatingPersonalized.has(modelName)) {
      this.personalizedVersion++
      removedPersonalized = this.clearByUrlPattern(PERSONALIZED_URL_PATTERN)
      removedRecentEpisodes = this.clearByUrlPattern(RECENT_EPISODES_URL_PATTERN)
    }
    let removedMe = 0
    if (this.modelsInvalidatingMe.has(modelName)) {
      this.meVersion++
      removedMe = this.clearByUrlPattern(ME_URL_PATTERN)
    }
    Logger.debug(`[ApiCacheManager] ${modelName}.${hook}: cleared user-progress cache slices (personalized=${removedPersonalized}, recentEpisodes=${removedRecentEpisodes}, me=${removedMe})`)
  }

  clear(model, hook) {
    const modelName = this.getModelName(model)
    if (this.highChurnModels.has(modelName)) {
      this.clearUserProgressSlices(modelName, hook)
      return
    }

    Logger.debug(`[ApiCacheManager] ${modelName}.${hook}: Clearing cache`)
    this.globalVersion++
    this.cache.clear()
  }

  /**
   * Reset hooks and clear cache. Used when applying backups
   */
  reset() {
    Logger.info(`[ApiCacheManager] Resetting cache`)

    this.init()
    this.globalVersion++
    this.cache.clear()
  }

  get middleware() {
    /**
     * @param {import('express').Request} req
     * @param {import('express').Response} res
     * @param {import('express').NextFunction} next
     */
    return (req, res, next) => {
      if (req.query.sort === 'random') {
        Logger.debug(`[ApiCacheManager] Skipping cache for random sort`)
        return next()
      }

      const key = { user: req.user.username, url: req.url }
      const stringifiedKey = JSON.stringify(key)
      Logger.debug(`[ApiCacheManager] count: ${this.cache.size} size: ${this.cache.calculatedSize}`)
      const cached = this.cache.get(stringifiedKey)
      if (cached) {
        Logger.debug(`[ApiCacheManager] Cache hit: ${stringifiedKey}`)
        res.set(cached.headers)
        res.status(cached.statusCode)
        res.send(cached.body)
        return
      }
      const requestCacheVersion = this.getCacheVersion(key.url)
      res.originalSend = res.send
      res.send = (body) => {
        if (this.getCacheVersion(key.url) !== requestCacheVersion) {
          Logger.debug(`[ApiCacheManager] Skipping cache set for invalidated in-flight request: ${stringifiedKey}`)
        } else {
          Logger.debug(`[ApiCacheManager] Cache miss: ${stringifiedKey}`)
          const cached = { body, headers: res.getHeaders(), statusCode: res.statusCode }
          if (PERSONALIZED_URL_PATTERN.test(key.url)) {
            Logger.debug(`[ApiCacheManager] Caching with ${this.ttlOptions.ttl} ms TTL`)
            this.cache.set(stringifiedKey, cached, this.ttlOptions)
          } else {
            this.cache.set(stringifiedKey, cached)
          }
        }
        res.originalSend(body)
      }
      next()
    }
  }
}
module.exports = ApiCacheManager
