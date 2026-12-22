const { expect } = require('chai')
const http = require('http')
const crypto = require('crypto')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const AudibleController = require('../../../server/controllers/AudibleController')
const AudibleSyncManager = require('../../../server/managers/AudibleSyncManager')
const PlaybackSessionManager = require('../../../server/managers/PlaybackSessionManager')
const { AudibleClient } = require('../../../server/audibleSync/client')
const { deriveKey } = require('../../../server/audibleSync/crypto')
const { oauthUrl, authorizationCode, challengeS256, newVerifier } = require('../../../server/audibleSync/oauth')
const { signRequest } = require('../../../server/audibleSync/sign')
const { resolveConflict, itemAsin } = require('../../../server/audibleSync/conflict')
const { listMarketplaces, lookupMarketplace, sweepDue, PULL_COOLDOWN_MS, PUSH_INTERVAL_MS } = require('../../../server/audibleSync/constants')
const { up, down } = require('../../../server/migrations/v3.0.0-audible-progress-sync')

const SECRET = 'audible-test-secret'

function capture() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code
      return this
    },
    send(body) {
      this.body = body
      return this
    },
    json(body) {
      this.body = body
      return this
    }
  }
}

function startMock() {
  const key = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 })
  const privateKeyPem = key.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
  const mock = {
    privateKeyPem,
    registerHits: 0,
    refreshHits: 0,
    deregisterHits: 0,
    getHits: 0,
    putHits: 0,
    licenseHits: 0,
    libraryHits: 0,
    putBodies: [],
    positions: {},
    libraryAcrs: {},
    includeAcr: true,
    failLicense: false,
    delayMs: 0,
    accessToken: 'access-1'
  }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const rawBody = Buffer.concat(chunks).toString('utf8')
    if (mock.delayMs && url.pathname === '/1.0/annotations/lastpositions') {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, mock.delayMs)
        req.on('close', () => {
          clearTimeout(timer)
          resolve()
        })
      })
      if (res.writableEnded || req.destroyed) return
    }
    const send = (status, body) => {
      const payload = body == null ? '' : JSON.stringify(body)
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(payload)
    }
    if (url.pathname === '/auth/register' && req.method === 'POST') {
      mock.registerHits++
      return send(200, {
        response: {
          success: {
            tokens: {
              bearer: { access_token: mock.accessToken, refresh_token: 'refresh-1', expires_in: 3600 },
              mac_dms: { adp_token: 'adp-1', device_private_key: privateKeyPem }
            }
          }
        }
      })
    }
    if (url.pathname === '/auth/token' && req.method === 'POST') {
      mock.refreshHits++
      if (!rawBody.includes('refresh-1')) return send(400, {})
      mock.accessToken = 'access-2'
      return send(200, { access_token: 'access-2', expires_in: '3600' })
    }
    if (url.pathname === '/auth/deregister') {
      mock.deregisterHits++
      return send(200, {})
    }
    if (url.pathname === '/1.0/annotations/lastpositions') {
      mock.getHits++
      if (!req.headers['x-adp-signature']) return send(401, {})
      const asins = (url.searchParams.get('asins') || '').split(',').filter(Boolean)
      const annots = []
      for (const asin of asins) {
        const position = mock.positions[asin]
        if (!position) continue
        const annot = {
          asin,
          last_position_heard: {
            status: position.status || 'Exists',
            position_ms: position.positionMs,
            last_updated: position.lastUpdated
          }
        }
        if (mock.includeAcr) annot.acr = position.acr || ''
        annots.push(annot)
      }
      return send(200, { asin_last_position_heard_annots: annots })
    }
    if (url.pathname === '/1.0/library' && req.method === 'GET') {
      mock.libraryHits++
      const items = Object.entries(mock.libraryAcrs).map(([asin, acr]) => ({ asin, acr }))
      return send(200, { items })
    }
    if (url.pathname.startsWith('/1.0/library/') && req.method === 'GET') {
      mock.libraryHits++
      const asin = decodeURIComponent(url.pathname.split('/').pop())
      if (!mock.libraryAcrs[asin]) return send(404, {})
      return send(200, { asin, acr: mock.libraryAcrs[asin] })
    }
    if (url.pathname.startsWith('/1.0/lastpositions/') && req.method === 'PUT') {
      mock.putHits++
      mock.putBodies.push(rawBody ? JSON.parse(rawBody) : {})
      return send(200, {})
    }
    if (url.pathname.includes('/licenserequest')) {
      mock.licenseHits++
      if (mock.failLicense) return send(403, {})
      return send(200, { content_metadata: { content_reference: { acr: 'ACR-LICENSE' } } })
    }
    send(404, {})
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        mock,
        base: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done))
      })
    })
  })
}

async function memoryDb() {
  Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
  Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
  await Database.buildModels()
}

describe('Audible progress sync', function () {
  this.timeout(20000)

  describe('protocol helpers', () => {
    it('builds an S256 PKCE login URL for every supported marketplace', () => {
      expect(listMarketplaces()).to.have.length(11)
      const market = lookupMarketplace('uk')
      const verifier = newVerifier()
      const url = new URL(oauthUrl(market, 'serialserialserialserialserialserialse', verifier))
      expect(url.origin).to.equal('https://www.amazon.co.uk')
      expect(url.pathname).to.equal('/ap/signin')
      expect(url.searchParams.get('openid.oa2.code_challenge_method')).to.equal('S256')
      expect(url.searchParams.get('openid.oa2.code_challenge')).to.equal(challengeS256(verifier))
      expect(url.searchParams.get('openid.oa2.client_id')).to.match(/^device:/)
      expect(authorizationCode('https://www.amazon.co.uk/ap/maplanding?openid.oa2.authorization_code=ABC')).to.equal('ABC')
      expect(authorizationCode('openid.oa2.authorization_code=RAW')).to.equal('RAW')
      expect(() => lookupMarketplace('zz')).to.throw(/Unsupported Audible marketplace/)
    })

    it('round-trips AES-256-GCM and rejects the wrong key', () => {
      const { encryptString, decryptString } = require('../../../server/audibleSync/crypto')
      const key = deriveKey(SECRET)
      const encoded = encryptString(key, JSON.stringify({ accessToken: 'tok-secret', refreshToken: 'ref-secret' }))
      expect(encoded).to.not.include('tok-secret')
      expect(JSON.parse(decryptString(key, encoded)).accessToken).to.equal('tok-secret')
      expect(() => decryptString(deriveKey('wrong-secret'), encoded)).to.throw(/decrypt/)
    })

    it('signs Audible requests with SHA256withRSA', () => {
      const key = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 })
      const pem = key.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
      const now = new Date('2020-01-01T00:00:00.000Z')
      const headers = signRequest('PUT', '/1.0/lastpositions/B00TEST001', '{"asin":"B00TEST001"}', 'adp-1', pem, now)
      expect(headers['x-adp-alg']).to.equal('SHA256withRSA:1.0')
      expect(headers['x-adp-token']).to.equal('adp-1')
      const signature = headers['x-adp-signature']
      const splitAt = signature.indexOf(':')
      const payload = `PUT\n/1.0/lastpositions/B00TEST001\n${signature.slice(splitAt + 1)}\n{"asin":"B00TEST001"}\nadp-1`
      expect(crypto.verify('RSA-SHA256', Buffer.from(payload), key.publicKey, Buffer.from(signature.slice(0, splitAt), 'base64'))).to.equal(true)
    })

    it('resolves newest-wins conflicts with a 5 second deadband', () => {
      expect(resolveConflict(1000, 20000, 1000, 9000, true, true)).to.equal('pull')
      expect(resolveConflict(20000, 1000, 9000, 1000, true, true)).to.equal('push')
      expect(resolveConflict(10000, 12000, 5000, 20000, true, true)).to.equal('skip')
      expect(resolveConflict(20000, 80000, 10000, 12000, true, true)).to.equal('skip')
      expect(resolveConflict(1000, 0, 8000, 0, true, false)).to.equal('push')
      expect(resolveConflict(0, 1000, 0, 8000, false, true)).to.equal('pull')
      expect(resolveConflict(0, 0, 0, 0, false, false)).to.equal('skip')
    })

    it('normalizes metadata ASINs and falls back to a path tag', () => {
      expect(itemAsin({ asin: ' b00meta001 ' })).to.equal('B00META001')
      expect(itemAsin({ metadata: { asin: 'B00META002' } })).to.equal('B00META002')
      expect(itemAsin({ asin: 'nope', relPath: 'Author/Title [B00PATH001]' })).to.equal('B00PATH001')
      expect(itemAsin({ asin: '', path: 'books/not-an-asin' })).to.equal('')
    })

    it('keeps a new account sweep off', () => {
      const account = { enabled: true, intervalMinutes: 0, lastSyncAt: 0 }
      expect(sweepDue(account, Date.now() + 7 * 24 * 60 * 60 * 1000)).to.equal(false)
      account.intervalMinutes = 15
      account.lastSyncAt = Date.now()
      expect(sweepDue(account, account.lastSyncAt + 14 * 60 * 1000)).to.equal(false)
      expect(sweepDue(account, account.lastSyncAt + 15 * 60 * 1000)).to.equal(true)
      account.enabled = false
      expect(sweepDue(account, account.lastSyncAt + 60 * 60 * 1000)).to.equal(false)
    })
  })

  describe('sync engine', () => {
    /** @type {import('../../../server/managers/AudibleSyncManager')} */
    let manager
    let user
    let libraryItem
    let book
    let httpMock
    let nowMs

    beforeEach(async () => {
      sinon.stub(Logger, 'info')
      sinon.stub(Logger, 'debug')
      sinon.stub(Logger, 'warn')
      sinon.stub(Logger, 'error')
      await memoryDb()
      httpMock = await startMock()
      nowMs = Date.now()
      const client = new AudibleClient({
        amazonBase: httpMock.base,
        audibleBase: httpMock.base,
        now: () => new Date(nowMs)
      })
      manager = new AudibleSyncManager({ sessions: [] }, client)
      manager.init(SECRET, { schedule: false })

      user = await Database.userModel.createRootUser('root', 'hash')
      user.mediaProgresses = []
      const library = await Database.libraryModel.create({ name: 'Books', mediaType: 'book' })
      const folder = await Database.libraryFolderModel.create({ path: '/library', libraryId: library.id })
      book = await Database.bookModel.create({
        title: 'Test Book',
        asin: 'B00TEST001',
        duration: 100,
        audioFiles: [],
        tags: [],
        narrators: [],
        genres: [],
        chapters: []
      })
      libraryItem = await Database.libraryItemModel.create({
        libraryFiles: [],
        path: '/library/Author/Title',
        relPath: 'Author/Title',
        mediaId: book.id,
        mediaType: 'book',
        libraryId: library.id,
        libraryFolderId: folder.id,
        isMissing: false
      })
      libraryItem.media = book
    })

    afterEach(async () => {
      manager.stop()
      if (httpMock) await httpMock.close()
      sinon.restore()
      if (Database.sequelize) await Database.sequelize.close()
    })

    async function connect() {
      const ctx = { audibleSyncManager: manager }
      const started = capture()
      await AudibleController.connect.call(ctx, { user, body: { marketplace: 'us' } }, started)
      expect(started.statusCode).to.equal(200)
      expect(started.body.loginUrl).to.include('code_challenge=')
      const done = capture()
      await AudibleController.complete.call(ctx, { user, body: { redirectUrl: 'https://www.amazon.com/ap/maplanding?openid.oa2.authorization_code=AUTHCODE' } }, done)
      expect(done.statusCode).to.equal(200)
      await manager.drain()
      return done.body
    }

    async function setProgress(currentTime, updatedAtMs) {
      const created = await Database.mediaProgressModel.create({
        userId: user.id,
        mediaItemId: book.id,
        mediaItemType: 'book',
        duration: 100,
        currentTime,
        isFinished: false,
        extraData: { libraryItemId: libraryItem.id, progress: currentTime / 100 }
      })
      await Database.sequelize.query('UPDATE "mediaProgresses" SET "updatedAt" = :updatedAt WHERE "id" = :id', {
        replacements: { updatedAt: new Date(updatedAtMs), id: created.id }
      })
      return created.reload()
    }

    it('stores encrypted credentials, hides them from status, and deregisters on disconnect', async () => {
      const status = await connect()
      expect(status.connected).to.equal(true)
      expect(status.marketplace).to.equal('us')
      expect(status.enabled).to.equal(true)
      expect(status.intervalMinutes).to.equal(0)
      expect(status.pullTimeoutSeconds).to.equal(3)
      expect(httpMock.mock.registerHits).to.equal(1)
      const row = await Database.audibleAccountModel.findOne({ where: { userId: user.id } })
      expect(row.credentials).to.not.include('access-1')
      expect(row.credentials).to.not.include('refresh-1')
      expect(row.credentials).to.not.include('PRIVATE KEY')
      const loaded = await Database.audibleAccountModel.loadPlain(user.id, deriveKey(SECRET))
      expect(loaded.credentials.accessToken).to.equal('access-1')
      expect(loaded.intervalMinutes).to.equal(0)
      let rejected = false
      try {
        await Database.audibleAccountModel.loadPlain(user.id, deriveKey('wrong-secret'))
      } catch {
        rejected = true
      }
      expect(rejected).to.equal(true)
      const listed = await Database.audibleAccountModel.listSweepAccounts(deriveKey(SECRET))
      expect(listed).to.have.length(0)
      expect(sweepDue(loaded, nowMs + 24 * 60 * 60 * 1000)).to.equal(false)

      const ctx = { audibleSyncManager: manager }
      const off = capture()
      await AudibleController.disconnect.call(ctx, { user }, off)
      expect(off.body.connected).to.equal(false)
      expect(httpMock.mock.deregisterHits).to.equal(1)
      expect(await Database.audibleAccountModel.findOne({ where: { userId: user.id } })).to.equal(null)
      const after = capture()
      await AudibleController.getStatus.call(ctx, { user }, after)
      const body = JSON.stringify(after.body)
      expect(body).to.not.include('access-1')
      expect(body).to.not.include('refresh-1')
      expect(body).to.not.include('PRIVATE KEY')
    })

    it('refreshes an expired access token and persists the new one', async () => {
      await connect()
      const account = await Database.audibleAccountModel.loadPlain(user.id, deriveKey(SECRET))
      account.credentials.expiresAt = nowMs - 60 * 1000
      await Database.audibleAccountModel.savePlain(account, deriveKey(SECRET))
      httpMock.mock.positions.B00TEST001 = { positionMs: 12000, lastUpdated: nowMs, status: 'Exists', acr: 'ACR1' }
      const result = await manager.syncNow(user)
      expect(result.pulled).to.be.at.least(1)
      expect(httpMock.mock.refreshHits).to.be.at.least(1)
      const saved = await Database.audibleAccountModel.loadPlain(user.id, deriveKey(SECRET))
      expect(saved.credentials.accessToken).to.equal('access-2')
    })

    it('pulls a newer Audible position, pushes a newer local position, and ignores a 5 second deadband', async () => {
      await connect()
      await setProgress(10, nowMs - 60 * 1000)
      httpMock.mock.positions.B00TEST001 = { positionMs: 40000, lastUpdated: nowMs, status: 'Exists', acr: 'ACR1' }
      const pulled = await manager.syncNow(user)
      expect(pulled.pulled).to.equal(1)
      let current = await Database.mediaProgressModel.findOne({ where: { userId: user.id, mediaItemId: book.id } })
      expect(Number(current.currentTime)).to.equal(40)

      const later = nowMs + 60 * 1000
      await Database.sequelize.query('UPDATE "mediaProgresses" SET "currentTime" = 70, "updatedAt" = :updatedAt WHERE "id" = :id', {
        replacements: { updatedAt: new Date(later), id: current.id }
      })
      httpMock.mock.putHits = 0
      const pushed = await manager.syncNow(user)
      expect(pushed.pushed).to.equal(1)
      expect(httpMock.mock.putHits).to.equal(1)
      expect(httpMock.mock.putBodies.at(-1)).to.include({ asin: 'B00TEST001', position_ms: 70000, acr: 'ACR1' })

      current = await Database.mediaProgressModel.findOne({ where: { userId: user.id, mediaItemId: book.id } })
      httpMock.mock.positions.B00TEST001 = { positionMs: 70100, lastUpdated: later + 1000, status: 'Exists', acr: 'ACR1' }
      const beforePuts = httpMock.mock.putHits
      const skipped = await manager.syncNow(user)
      expect(skipped.skipped).to.be.at.least(1)
      expect(skipped.pulled).to.equal(0)
      expect(skipped.pushed).to.equal(0)
      expect(httpMock.mock.putHits).to.equal(beforePuts)
      current = await current.reload()
      expect(Number(current.currentTime)).to.equal(70)
    })

    it('skips a push when no ACR is available and continues the sync', async () => {
      await connect()
      await setProgress(55, nowMs + 30 * 1000)
      httpMock.mock.includeAcr = false
      httpMock.mock.failLicense = true
      httpMock.mock.positions.B00TEST001 = { positionMs: 1000, lastUpdated: nowMs, status: 'Exists' }
      const result = await manager.syncNow(user)
      expect(result.failed).to.equal(0)
      expect(httpMock.mock.putHits).to.equal(0)
      expect(result.skipped).to.be.at.least(1)
    })

    it('uses a library ACR when last positions omit it', async () => {
      await connect()
      await setProgress(55, nowMs + 30 * 1000)
      httpMock.mock.includeAcr = false
      httpMock.mock.failLicense = true
      httpMock.mock.libraryAcrs.B00TEST001 = 'ACR-LIBRARY'
      httpMock.mock.positions.B00TEST001 = { positionMs: 1000, lastUpdated: nowMs, status: 'Exists' }
      const result = await manager.syncNow(user)
      expect(result.pushed).to.equal(1)
      expect(httpMock.mock.putBodies.at(-1).acr).to.equal('ACR-LIBRARY')
      expect(await Database.audibleAcrModel.cached(user.id, 'B00TEST001')).to.equal('ACR-LIBRARY')
    })

    it('cools down open pulls for 45 seconds per user and ASIN', async () => {
      await connect()
      httpMock.mock.positions.B00TEST001 = { positionMs: 33000, lastUpdated: nowMs, status: 'Exists', acr: 'ACR1' }
      const before = httpMock.mock.getHits
      await manager.pullForRequest(user, libraryItem)
      expect(httpMock.mock.getHits).to.be.greaterThan(before)
      const current = await Database.mediaProgressModel.findOne({ where: { userId: user.id, mediaItemId: book.id } })
      expect(Number(current.currentTime)).to.equal(33)
      const mid = httpMock.mock.getHits
      await manager.pullForRequest(user, libraryItem)
      expect(httpMock.mock.getHits).to.equal(mid)
      nowMs += PULL_COOLDOWN_MS + 1000
      await manager.pullForRequest(user, libraryItem)
      expect(httpMock.mock.getHits).to.be.greaterThan(mid)
    })

    it('fails open when a play pull exceeds the configured timeout', async () => {
      await connect()
      const ctx = { audibleSyncManager: manager }
      const patched = capture()
      await AudibleController.update.call(ctx, { user, body: { pullTimeoutSeconds: 1 } }, patched)
      expect(patched.body.pullTimeoutSeconds).to.equal(1)
      const tooSmall = capture()
      await AudibleController.update.call(ctx, { user, body: { pullTimeoutSeconds: 0 } }, tooSmall)
      expect(tooSmall.statusCode).to.equal(400)
      const tooBig = capture()
      await AudibleController.update.call(ctx, { user, body: { pullTimeoutSeconds: 31 } }, tooBig)
      expect(tooBig.statusCode).to.equal(400)
      httpMock.mock.delayMs = 4000
      httpMock.mock.positions.B00TEST001 = { positionMs: 50000, lastUpdated: nowMs, status: 'Exists', acr: 'ACR1' }
      const started = Date.now()
      await manager.pullForRequest(user, libraryItem)
      expect(Date.now() - started).to.be.lessThan(2500)
      expect(await Database.mediaProgressModel.findOne({ where: { userId: user.id, mediaItemId: book.id } })).to.equal(null)
    })

    it('throttles playback pushes to 3 minutes and flushes on close', async () => {
      await connect()
      httpMock.mock.positions.B00TEST001 = { positionMs: 1000, lastUpdated: nowMs - 60 * 1000, status: 'Exists', acr: 'ACR1' }
      await setProgress(20, nowMs)
      httpMock.mock.putHits = 0
      manager.pushItem(user.id, libraryItem.id, null, false)
      await manager.drain()
      expect(httpMock.mock.putHits).to.equal(1)

      await Database.sequelize.query('UPDATE "mediaProgresses" SET "currentTime" = 40, "updatedAt" = :updatedAt WHERE "userId" = :userId', {
        replacements: { updatedAt: new Date(nowMs + 20 * 1000), userId: user.id }
      })
      manager.pushItem(user.id, libraryItem.id, null, false)
      await manager.drain()
      expect(httpMock.mock.putHits).to.equal(1)

      await Database.sequelize.query('UPDATE "mediaProgresses" SET "currentTime" = 55, "updatedAt" = :updatedAt WHERE "userId" = :userId', {
        replacements: { updatedAt: new Date(nowMs + 40 * 1000), userId: user.id }
      })
      manager.pushItem(user.id, libraryItem.id, null, true)
      await manager.drain()
      expect(httpMock.mock.putHits).to.equal(2)
      expect(httpMock.mock.putBodies.at(-1).position_ms).to.equal(55000)

      nowMs += PUSH_INTERVAL_MS + 1000
      await Database.sequelize.query('UPDATE "mediaProgresses" SET "currentTime" = 80 WHERE "userId" = :userId', {
        replacements: { userId: user.id }
      })
      manager.pushItem(user.id, libraryItem.id, null, false)
      await manager.drain()
      expect(httpMock.mock.putHits).to.equal(3)
    })

    it('does not pull over an open playback session', async () => {
      await connect()
      await setProgress(10, nowMs - 60 * 1000)
      manager.playbackSessionManager = { sessions: [{ userId: user.id, libraryItemId: libraryItem.id, episodeId: null }] }
      httpMock.mock.positions.B00TEST001 = { positionMs: 40000, lastUpdated: nowMs, status: 'Exists', acr: 'ACR1' }
      const result = await manager.syncNow(user)
      expect(result.pulled).to.equal(0)
      const current = await Database.mediaProgressModel.findOne({ where: { userId: user.id, mediaItemId: book.id } })
      expect(Number(current.currentTime)).to.equal(10)
    })

    it('rejects a sweep interval under 5 minutes and accepts off', async () => {
      await connect()
      const ctx = { audibleSyncManager: manager }
      const bad = capture()
      await AudibleController.update.call(ctx, { user, body: { intervalMinutes: 1 } }, bad)
      expect(bad.statusCode).to.equal(400)
      const off = capture()
      await AudibleController.update.call(ctx, { user, body: { enabled: false, intervalMinutes: 0 } }, off)
      expect(off.statusCode).to.equal(200)
      expect(off.body.enabled).to.equal(false)
      expect(off.body.intervalMinutes).to.equal(0)
    })
  })

  describe('playback hooks fail open', () => {
    it('starts playback when the Audible pull throws and flushes on close', async () => {
      global.MetadataPath = require('os').tmpdir()
      const playback = new PlaybackSessionManager()
      const calls = []
      playback.audibleSyncManager = {
        pullForRequest: async () => {
          throw new Error('audible down')
        },
        pushItem: (...args) => calls.push(args)
      }
      playback.getDeviceInfo = async () => ({ id: 'device-1' })
      playback.startSession = async () => ({ toJSONForClient: () => ({ started: true }) })
      const res = capture()
      await playback.startSessionRequest({ user: { id: 'user-1' }, libraryItem: { id: 'item-1' }, body: {} }, res, null)
      expect(res.body).to.deep.equal({ started: true })

      playback.syncSession = async () => {}
      playback.saveSession = () => {}
      const user = { id: 'user-1', toJSONForPublic: () => ({}) }
      const session = { id: 'session-1', userId: 'user-1', libraryItemId: 'item-1', episodeId: null }
      await playback.closeSession(user, session, { currentTime: 12 })
      expect(calls.some((call) => call[1] === 'item-1' && call[3] === true)).to.equal(true)
    })
  })

  describe('migration', () => {
    it('creates Audible tables and drops them on downgrade', async () => {
      const sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
      const queryInterface = sequelize.getQueryInterface()
      sinon.stub(Logger, 'info')
      try {
        await queryInterface.createTable('users', { id: { type: Sequelize.UUID, primaryKey: true } })
        await up({ context: { queryInterface, logger: Logger } })
        expect(await queryInterface.tableExists('audibleAccounts')).to.equal(true)
        expect(await queryInterface.tableExists('audiblePendingLogins')).to.equal(true)
        expect(await queryInterface.tableExists('audibleAcrs')).to.equal(true)
        await up({ context: { queryInterface, logger: Logger } })
        await down({ context: { queryInterface, logger: Logger } })
        expect(await queryInterface.tableExists('audibleAccounts')).to.equal(false)
        expect(await queryInterface.tableExists('audiblePendingLogins')).to.equal(false)
        expect(await queryInterface.tableExists('audibleAcrs')).to.equal(false)
        expect(await queryInterface.tableExists('users')).to.equal(true)
      } finally {
        sinon.restore()
        await sequelize.close()
      }
    })
  })
})
