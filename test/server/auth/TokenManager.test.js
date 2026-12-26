const { expect } = require('chai')
const sinon = require('sinon')
const { Op } = require('sequelize')

const Database = require('../../../server/Database')
const jwt = require('../../../server/libs/jsonwebtoken')

// Database → Auth → TokenManager circular require can leave TokenManager with a partial Database reference; reload before each test
function loadTokenManager() {
  delete require.cache[require.resolve('../../../server/auth/TokenManager')]
  return require('../../../server/auth/TokenManager')
}

describe('TokenManager', () => {
  const secret = 'test-jwt-secret'
  const userId = 'user-uuid-1'
  let TokenManager
  let tokenManager

  beforeEach(() => {
    TokenManager = loadTokenManager()
    TokenManager.TokenSecret = secret
    tokenManager = new TokenManager()
  })

  afterEach(() => {
    sinon.restore()
  })

  describe('validateAccessToken', () => {
    it('accepts access tokens', () => {
      const accessToken = jwt.sign({ userId, type: 'access' }, secret, { expiresIn: 3600 })
      const decoded = TokenManager.validateAccessToken(accessToken)
      expect(decoded.userId).to.equal(userId)
      expect(decoded.type).to.equal('access')
    })
  })

  describe('jwtAuthCheck', () => {
    const user = { id: userId, username: 'testuser', isActive: true }

    it('rejects legacy API tokens that have no type or expiration', async () => {
      const legacyToken = jwt.sign({ userId, username: 'testuser' }, secret)
      const decoded = jwt.verify(legacyToken, secret)
      const done = sinon.spy()

      await tokenManager.jwtAuthCheck(decoded, done)

      expect(done.calledWith(null, null)).to.be.true
    })

    it('rejects refresh tokens for API auth', async () => {
      const refreshToken = tokenManager.generateRefreshToken(user)
      const decoded = jwt.verify(refreshToken, secret)
      const done = sinon.spy()

      await tokenManager.jwtAuthCheck(decoded, done)

      expect(done.calledWith(null, null)).to.be.true
    })

    it('allows access tokens for active users', async () => {
      sinon.stub(Database, 'userModel').get(() => ({
        getUserByIdOrOldId: sinon.stub().resolves(user)
      }))
      const decoded = jwt.verify(tokenManager.generateTempAccessToken(user), secret)
      const done = sinon.spy()

      await tokenManager.jwtAuthCheck(decoded, done)

      expect(done.calledWith(null, user)).to.be.true
    })
  })

  describe('invalidateJwtSessionsForUser', () => {
    const targetUser = { id: userId, username: 'testuser' }
    const currentSession = {
      id: 'session-current',
      userId,
      refreshToken: 'refresh-current'
    }

    /** Minimal req/res for session invalidation (ApiRouter provides auth on real requests). */
    function makeReq({ requestUserId = userId, refreshToken = null, cookieRefreshToken = null } = {}) {
      return {
        user: { id: requestUserId },
        cookies: cookieRefreshToken ? { refresh_token: cookieRefreshToken } : {},
        headers: refreshToken ? { 'x-refresh-token': refreshToken } : {}
      }
    }

    let sessionFindOne
    let sessionDestroy
    let rotateStub

    beforeEach(() => {
      sessionFindOne = sinon.stub().resolves(currentSession)
      sessionDestroy = sinon.stub().resolves(1)
      sinon.stub(Database, 'sessionModel').get(() => ({
        findOne: sessionFindOne,
        destroy: sessionDestroy
      }))
      rotateStub = sinon.stub(tokenManager, 'rotateTokensForSession').resolves({
        accessToken: 'access-new',
        refreshToken: 'refresh-new'
      })
    })

    it('self password change: keeps current session, deletes others', async () => {
      const req = makeReq({ refreshToken: 'refresh-current' })
      const res = { cookie: sinon.spy() }

      const result = await tokenManager.invalidateJwtSessionsForUser(targetUser, req, res)

      // Found this device's session using the x-refresh-token header
      expect(sessionFindOne.calledOnce).to.be.true
      const findWhere = sessionFindOne.firstCall.args[0].where
      expect(findWhere.userId).to.equal(userId)
      expect(findWhere[Op.or]).to.deep.equal([{ refreshToken: 'refresh-current' }, { lastRefreshToken: 'refresh-current' }])

      // Rotated in place (no grace period) so the caller keeps a valid session
      expect(rotateStub.calledOnceWith(currentSession, targetUser, req, res, false)).to.be.true

      // Deleted all other sessions, but not this one
      expect(sessionDestroy.calledOnce).to.be.true
      const destroyWhere = sessionDestroy.firstCall.args[0].where
      expect(destroyWhere.userId).to.equal(userId)
      expect(destroyWhere.id[Op.ne]).to.equal(currentSession.id)

      expect(result).to.deep.equal({ accessToken: 'access-new', refreshToken: 'refresh-new' })
    })

    it('admin password reset: deletes all target sessions', async () => {
      const req = makeReq({ requestUserId: 'admin-id', refreshToken: 'refresh-current' })
      const res = { cookie: sinon.spy() }

      const result = await tokenManager.invalidateJwtSessionsForUser(targetUser, req, res)

      // Token rotation did not happen because target is a different user
      expect(sessionFindOne.called).to.be.false
      expect(rotateStub.called).to.be.false

      expect(sessionDestroy.calledOnceWith(sinon.match({ where: { userId } }))).to.be.true
      expect(result).to.equal(null)
    })

    it('destroys all user sessions and returns null if rotateTokensForSession returns null', async () => {
      rotateStub.resolves(null)
      const req = makeReq({ refreshToken: 'refresh-current' })
      const res = { cookie: sinon.spy() }

      const result = await tokenManager.invalidateJwtSessionsForUser(targetUser, req, res)

      expect(rotateStub.calledOnceWith(currentSession, targetUser, req, res, false)).to.be.true
      expect(sessionDestroy.calledOnceWith(sinon.match({ where: { userId } }))).to.be.true
      expect(sessionDestroy.firstCall.args[0].where.id).to.equal(undefined)
      expect(result).to.equal(null)
    })

    it('prefers x-refresh-token header over cookie and handles undefined req.cookies', async () => {
      const req = { user: { id: userId }, headers: { 'x-refresh-token': 'header-tok' }, cookies: { refresh_token: 'cookie-tok' } }
      const res = { cookie: sinon.spy() }
      await tokenManager.invalidateJwtSessionsForUser(targetUser, req, res)
      expect(sessionFindOne.firstCall.args[0].where[Op.or]).to.deep.equal([{ refreshToken: 'header-tok' }, { lastRefreshToken: 'header-tok' }])

      sessionFindOne.resetHistory()
      sessionDestroy.resetHistory()
      const reqNoCookies = { user: { id: userId }, headers: {} }
      const res2 = { cookie: sinon.spy() }
      const resNull = await tokenManager.invalidateJwtSessionsForUser(targetUser, reqNoCookies, res2)
      expect(resNull).to.equal(null)
      expect(sessionFindOne.called).to.be.false
      expect(sessionDestroy.calledOnceWith(sinon.match({ where: { userId } }))).to.be.true

      sessionFindOne.resetHistory()
      sessionDestroy.resetHistory()
      const reqInvalidCookie = { user: { id: userId }, headers: {}, cookies: { refresh_token: { invalid: true } } }
      const res3 = { cookie: sinon.spy() }
      const resInvalid = await tokenManager.invalidateJwtSessionsForUser(targetUser, reqInvalidCookie, res3)
      expect(resInvalid).to.equal(null)
      expect(sessionFindOne.called).to.be.false
      expect(sessionDestroy.calledOnceWith(sinon.match({ where: { userId } }))).to.be.true
    })

    it('destroys all sessions if matched session via lastRefreshToken has expired grace period', async () => {
      sessionFindOne.resolves({
        id: 'session-expired',
        userId,
        refreshToken: 'newer-token',
        lastRefreshToken: 'refresh-old',
        expiresAt: new Date(Date.now() + 60000),
        lastRefreshTokenExpiresAt: new Date(Date.now() - 1000)
      })
      const req = makeReq({ refreshToken: 'refresh-old' })
      const res = { cookie: sinon.spy() }

      const result = await tokenManager.invalidateJwtSessionsForUser(targetUser, req, res)

      expect(rotateStub.called).to.be.false
      expect(sessionDestroy.calledOnceWith(sinon.match({ where: { userId } }))).to.be.true
      expect(result).to.equal(null)
    })
  })

  describe('rotateTokensForSession null session race & strict rotation (#5846)', () => {
    it('returns null and skips setting cookie when raced session was concurrently deleted', async () => {
      const sessionUpdate = sinon.stub().resolves([0])
      const sessionFindOne = sinon.stub().resolves(null)
      sinon.stub(Database, 'sessionModel').get(() => ({
        update: sessionUpdate,
        findOne: sessionFindOne
      }))

      const session = { id: 'sess-1', refreshToken: 'old-refresh' }
      const user = { id: userId, username: 'testuser' }
      const req = { protocol: 'http', get: () => 'localhost', headers: {} }
      const res = { cookie: sinon.spy() }

      const result = await tokenManager.rotateTokensForSession(session, user, req, res)

      expect(result).to.equal(null)
      expect(sessionFindOne.calledOnceWith({ where: { id: 'sess-1' } })).to.be.true
      expect(res.cookie.called).to.be.false
    })

    it('clears lastRefreshToken on concurrent rotation race when gracePeriod is false', async () => {
      const sessionUpdate = sinon.stub()
      sessionUpdate.onFirstCall().resolves([0])
      sessionUpdate.onSecondCall().resolves([1])
      const sessionFindOne = sinon.stub().resolves({
        id: 'sess-1',
        refreshToken: 'raced-refresh',
        lastRefreshToken: 'old-refresh',
        lastRefreshTokenExpiresAt: new Date(Date.now() + 600000)
      })
      sinon.stub(Database, 'sessionModel').get(() => ({
        update: sessionUpdate,
        findOne: sessionFindOne
      }))

      const session = { id: 'sess-1', refreshToken: 'old-refresh' }
      const user = { id: userId, username: 'testuser' }
      const req = { protocol: 'http', get: () => 'localhost', headers: {} }
      const res = { cookie: sinon.spy() }

      const result = await tokenManager.rotateTokensForSession(session, user, req, res, false)

      expect(result).to.be.an('object')
      expect(sessionUpdate.calledTwice).to.be.true
      expect(sessionUpdate.secondCall.args[0].lastRefreshToken).to.equal(null)
      expect(sessionUpdate.secondCall.args[0].lastRefreshTokenExpiresAt).to.equal(null)
      expect(session.lastRefreshToken).to.equal(null)
      expect(res.cookie.calledOnce).to.be.true
    })

    it('handleRefreshToken returns Invalid refresh token without setting cookie when rotateTokensForSession returns null', async () => {
      const refreshTok = tokenManager.generateRefreshToken({ id: userId, username: 'testuser' })
      const session = {
        id: 'sess-1',
        refreshToken: refreshTok,
        expiresAt: new Date(Date.now() + 60000)
      }
      sinon.stub(Database, 'sessionModel').get(() => ({
        findOne: sinon.stub().resolves(session)
      }))
      sinon.stub(Database, 'userModel').get(() => ({
        getUserById: sinon.stub().resolves({ id: userId, username: 'testuser', isActive: true })
      }))
      const rotateStub = sinon.stub(tokenManager, 'rotateTokensForSession').resolves(null)
      const res = { cookie: sinon.spy() }

      const result = await tokenManager.handleRefreshToken(refreshTok, { cookies: { refresh_token: refreshTok }, headers: {} }, res)

      expect(rotateStub.calledOnce).to.be.true
      expect(res.cookie.called).to.be.false
      expect(result).to.deep.equal({ error: 'Invalid refresh token' })
    })

    it('returns null without setting cookie when strict rotation clearedCount is 0', async () => {
      const sessionUpdate = sinon.stub()
      sessionUpdate.onFirstCall().resolves([0])
      sessionUpdate.onSecondCall().resolves([0])
      const sessionFindOne = sinon.stub().resolves({ id: 'sess-1', refreshToken: 'raced-refresh' })
      sinon.stub(Database, 'sessionModel').get(() => ({
        update: sessionUpdate,
        findOne: sessionFindOne
      }))

      const session = { id: 'sess-1', refreshToken: 'old-refresh' }
      const user = { id: userId, username: 'testuser' }
      const req = { protocol: 'http', get: () => 'localhost', headers: {} }
      const res = { cookie: sinon.spy() }

      const result = await tokenManager.rotateTokensForSession(session, user, req, res, false)
      expect(result).to.equal(null)
      expect(res.cookie.called).to.be.false
    })

    it('returns null without setting cookie on gracePeriod=true race without grace match', async () => {
      const sessionUpdate = sinon.stub().resolves([0])
      const sessionFindOne = sinon.stub().resolves({
        id: 'sess-1',
        refreshToken: 'post-pw-change',
        lastRefreshToken: null,
        lastRefreshTokenExpiresAt: null
      })
      sinon.stub(Database, 'sessionModel').get(() => ({
        update: sessionUpdate,
        findOne: sessionFindOne
      }))

      const session = { id: 'sess-1', refreshToken: 'old-refresh' }
      const user = { id: userId, username: 'testuser' }
      const req = { protocol: 'http', get: () => 'localhost', headers: {} }
      const res = { cookie: sinon.spy() }

      const result = await tokenManager.rotateTokensForSession(session, user, req, res, true)
      expect(result).to.equal(null)
      expect(res.cookie.called).to.be.false
    })

    it('invalidateRefreshToken destroys sessions matching refreshToken or lastRefreshToken', async () => {
      const destroyStub = sinon.stub().resolves(1)
      sinon.stub(Database, 'sessionModel').get(() => ({
        destroy: destroyStub
      }))

      const ok = await tokenManager.invalidateRefreshToken('grace-tok')
      expect(ok).to.equal(true)
      expect(destroyStub.calledOnce).to.be.true
      expect(destroyStub.firstCall.args[0].where[Op.or]).to.deep.equal([{ refreshToken: 'grace-tok' }, { lastRefreshToken: 'grace-tok' }])
    })
  })
})
