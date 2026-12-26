const { expect } = require('chai')
const sinon = require('sinon')
const { Op, Sequelize } = require('sequelize')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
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
  })

  describe('Session oidcIdToken persistence', () => {
    let user

    beforeEach(async () => {
      global.ServerSettings = {}
      Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
      Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
      await Database.buildModels()

      sinon.stub(Logger, 'info')
      sinon.stub(Logger, 'debug')
      sinon.stub(Logger, 'warn')
      sinon.stub(Logger, 'error')

      user = await Database.userModel.create({ username: 'oidc-user', type: 'user', isActive: true })
    })

    afterEach(async () => {
      await Database.sequelize.close()
    })

    it('persists and retrieves a realistically sized PQ ID token on the session and excludes it from toJSON', async () => {
      // ML-DSA-87 JWTs exceed the ~4 KB browser cookie limit (~6.2 KB base64url signature plus header/payload)
      const pqIdToken = `${Buffer.from('{"alg":"ML-DSA-87","typ":"JWT"}').toString('base64url')}.${Buffer.from('{"sub":"user-1","iss":"https://idp.example"}').toString('base64url')}.${'A'.repeat(6200)}`
      const req = { headers: { 'user-agent': 'TestBrowser/1.0' }, socket: { remoteAddress: '127.0.0.1' } }

      const { refreshToken, session } = await tokenManager.createTokensAndSession(user, req, pqIdToken)

      expect(pqIdToken.length).to.be.greaterThan(4096)
      expect(session.oidcIdToken).to.equal(pqIdToken)
      expect(session.toJSON()).to.not.have.property('oidcIdToken')
      expect(await tokenManager.getOidcIdTokenForRefreshToken(refreshToken)).to.equal(pqIdToken)

      // Deleting the session removes the stored ID token
      await tokenManager.invalidateRefreshToken(refreshToken)
      expect(await tokenManager.getOidcIdTokenForRefreshToken(refreshToken)).to.equal(null)
    })

    it('defaults oidcIdToken to null when omitted and preserves it across refresh token rotation', async () => {
      const req = { headers: { 'user-agent': 'TestBrowser/1.0' }, socket: { remoteAddress: '127.0.0.1' }, get: () => null }
      const res = { cookie: sinon.spy() }

      const localResult = await tokenManager.createTokensAndSession(user, req)
      expect(localResult.session.oidcIdToken).to.equal(null)
      expect(await tokenManager.getOidcIdTokenForRefreshToken(localResult.refreshToken)).to.equal(null)

      const pqIdToken = `hdr.pay.${'B'.repeat(5000)}`
      const oidcResult = await tokenManager.createTokensAndSession(user, req, pqIdToken)
      const rotated = await tokenManager.rotateTokensForSession(oidcResult.session, user, req, res)

      expect(await tokenManager.getOidcIdTokenForRefreshToken(rotated.refreshToken)).to.equal(pqIdToken)
      expect(await tokenManager.getOidcIdTokenForRefreshToken(oidcResult.refreshToken)).to.equal(pqIdToken)
    })
  })
})
