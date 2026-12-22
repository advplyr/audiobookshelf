// Import dependencies and modules for testing
const { expect } = require('chai')
const sinon = require('sinon')
const { LRUCache } = require('lru-cache')
const ApiCacheManager = require('../../../server/managers/ApiCacheManager')

describe('ApiCacheManager', () => {
  let cache
  let req
  let res
  let next
  let manager

  beforeEach(() => {
    cache = { get: sinon.stub(), set: sinon.spy() }
    req = { user: { username: 'testUser' }, url: '/test-url', query: {} }
    res = { send: sinon.spy(), getHeaders: sinon.stub(), statusCode: 200, status: sinon.spy(), set: sinon.spy() }
    next = sinon.spy()
  })

  describe('middleware', () => {
    it('should send cached data if available', () => {
      // Arrange
      const cachedData = { body: 'cached data', headers: { 'content-type': 'application/json' }, statusCode: 200 }
      cache.get.returns(cachedData)
      const key = JSON.stringify({ user: req.user.username, url: req.url })
      manager = new ApiCacheManager(cache)

      // Act
      manager.middleware(req, res, next)

      // Assert
      expect(cache.get.calledOnce).to.be.true
      expect(cache.get.calledWith(key)).to.be.true
      expect(res.set.calledOnce).to.be.true
      expect(res.set.calledWith(cachedData.headers)).to.be.true
      expect(res.status.calledOnce).to.be.true
      expect(res.status.calledWith(cachedData.statusCode)).to.be.true
      expect(res.send.calledOnce).to.be.true
      expect(res.send.calledWith(cachedData.body)).to.be.true
      expect(res.originalSend).to.be.undefined
      expect(next.called).to.be.false
      expect(cache.set.called).to.be.false
    })

    it('should cache and send response if data is not cached', () => {
      // Arrange
      cache.get.returns(null)
      const headers = { 'content-type': 'application/json' }
      res.getHeaders.returns(headers)
      const body = 'response data'
      const statusCode = 200
      const responseData = { body, headers, statusCode }
      const key = JSON.stringify({ user: req.user.username, url: req.url })
      manager = new ApiCacheManager(cache)

      // Act
      manager.middleware(req, res, next)
      res.send(body)

      // Assert
      expect(cache.get.calledOnce).to.be.true
      expect(cache.get.calledWith(key)).to.be.true
      expect(next.calledOnce).to.be.true
      expect(cache.set.calledOnce).to.be.true
      expect(cache.set.calledWith(key, responseData)).to.be.true
      expect(res.originalSend.calledOnce).to.be.true
      expect(res.originalSend.calledWith(body)).to.be.true
    })

    it('should cache personalized response with 30 minutes TTL', () => {
      // Arrange
      cache.get.returns(null)
      const headers = { 'content-type': 'application/json' }
      res.getHeaders.returns(headers)
      const body = 'personalized data'
      const statusCode = 200
      const responseData = { body, headers, statusCode }
      req.url = '/libraries/id/personalized'
      const key = JSON.stringify({ user: req.user.username, url: req.url })
      const ttlOptions = { ttl: 30 * 60 * 1000 }
      manager = new ApiCacheManager(cache, ttlOptions)

      // Act
      manager.middleware(req, res, next)
      res.send(body)

      // Assert
      expect(cache.get.calledOnce).to.be.true
      expect(cache.get.calledWith(key)).to.be.true
      expect(next.calledOnce).to.be.true
      expect(cache.set.calledOnce).to.be.true
      expect(cache.set.calledWith(key, responseData, ttlOptions)).to.be.true
      expect(res.originalSend.calledOnce).to.be.true
      expect(res.originalSend.calledWith(body)).to.be.true
    })
  })

  describe('clear on mediaProgress', () => {
    it('should remove recent-episodes cache entries', () => {
      const key = JSON.stringify({ user: 'u', url: '/libraries/abc-123/recent-episodes?limit=50&page=0' })
      const cache = new LRUCache({ max: 10 })
      cache.set(key, { body: '[]', headers: {}, statusCode: 200 })
      const manager = new ApiCacheManager(cache)

      manager.clear({ name: 'mediaProgress' }, 'afterUpdate')

      expect(cache.get(key)).to.be.undefined
    })
  })

  describe('clear on high-churn Sequelize instances', () => {
    // Real Sequelize models are PascalCase classes registered with a camelCase
    // modelName, which Sequelize exposes as options.name.singular.
    class MediaProgress {}
    MediaProgress.options = { name: { singular: 'mediaProgress', plural: 'mediaProgresses' } }
    class PlaybackSession {}
    PlaybackSession.options = { name: { singular: 'playbackSession', plural: 'playbackSessions' } }

    it('should not clear the whole cache when a MediaProgress instance updates', () => {
      const statsKey = JSON.stringify({ user: 'u', url: '/libraries/abc-123/stats' })
      const personalizedKey = JSON.stringify({ user: 'u', url: '/libraries/abc-123/personalized' })
      const cache = new LRUCache({ max: 10 })
      cache.set(statsKey, { body: '{}', headers: {}, statusCode: 200 })
      cache.set(personalizedKey, { body: '{}', headers: {}, statusCode: 200 })
      const manager = new ApiCacheManager(cache)

      manager.clear(new MediaProgress(), 'afterUpdate')

      expect(cache.get(statsKey)).to.not.be.undefined
      expect(cache.get(personalizedKey)).to.be.undefined
    })

    it('should not clear the whole cache for bulk updates of a high-churn model', () => {
      const statsKey = JSON.stringify({ user: 'u', url: '/libraries/abc-123/stats' })
      const cache = new LRUCache({ max: 10 })
      cache.set(statsKey, { body: '{}', headers: {}, statusCode: 200 })
      const manager = new ApiCacheManager(cache)

      manager.clear({ model: PlaybackSession }, 'afterBulkUpdate')

      expect(cache.get(statsKey)).to.not.be.undefined
    })
  })

  describe('in-flight invalidation', () => {
    it('should not cache response when full clear happens while request is in flight', () => {
      const lruCache = new LRUCache({ max: 10 })
      req.url = '/libraries/abc-123/personalized?include=rssfeed,share'
      res.getHeaders.returns({ 'content-type': 'application/json' })
      manager = new ApiCacheManager(lruCache)

      manager.middleware(req, res, next)
      manager.clear({ name: 'libraryItem' }, 'afterCreate')
      res.send('stale personalized data')

      const key = JSON.stringify({ user: req.user.username, url: req.url })
      expect(lruCache.get(key)).to.be.undefined
      expect(res.originalSend.calledOnceWith('stale personalized data')).to.be.true
    })

    it('should not cache personalized or recent-episodes response when mediaProgress updates while in flight', () => {
      const lruCache = new LRUCache({ max: 10 })
      req.url = '/libraries/abc-123/personalized'
      res.getHeaders.returns({ 'content-type': 'application/json' })
      manager = new ApiCacheManager(lruCache)

      manager.middleware(req, res, next)
      manager.clear({ name: 'mediaProgress' }, 'afterUpdate')
      res.send('stale personalized data')

      const key = JSON.stringify({ user: req.user.username, url: req.url })
      expect(lruCache.get(key)).to.be.undefined
      expect(res.originalSend.calledOnceWith('stale personalized data')).to.be.true
    })

    it('should still cache unrelated endpoints when a high-churn slice clears while in flight', () => {
      const lruCache = new LRUCache({ max: 10 })
      req.url = '/libraries/abc-123/stats'
      res.getHeaders.returns({ 'content-type': 'application/json' })
      manager = new ApiCacheManager(lruCache)

      manager.middleware(req, res, next)
      manager.clear({ name: 'session' }, 'afterCreate')
      res.send('fresh stats')

      const key = JSON.stringify({ user: req.user.username, url: req.url })
      expect(lruCache.get(key)).to.deep.equal({
        body: 'fresh stats',
        headers: { 'content-type': 'application/json' },
        statusCode: 200
      })
    })
  })

  describe('getModelName', () => {
    it('should prefer instance constructor name over name column value', () => {
      class author {
        constructor(name) {
          this.name = name
        }
      }
      const lruCache = new LRUCache({ max: 10 })
      const key = JSON.stringify({ user: 'u', url: '/libraries/abc-123/stats' })
      lruCache.set(key, { body: '{}', headers: {}, statusCode: 200 })
      manager = new ApiCacheManager(lruCache)

      // An author named "session" must still clear the full cache, not be treated as the high-churn session model
      const instance = new author('session')
      expect(manager.getModelName(instance)).to.equal('author')
      manager.clear(instance, 'afterCreate')
      expect(lruCache.get(key)).to.be.undefined
    })

    it('should resolve model name from arrays and bulk hook options', () => {
      class libraryItem {}
      manager = new ApiCacheManager(cache)

      expect(manager.getModelName([new libraryItem()])).to.equal('libraryItem')
      expect(manager.getModelName({ model: { name: 'mediaProgress' } })).to.equal('mediaProgress')
    })
  })
})
