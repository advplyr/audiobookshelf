const { expect } = require('chai')
const sinon = require('sinon')
const passport = require('passport')

// Load Database first so Auth resolves cleanly before the circular require completes.
require('../../../server/Database')
const Auth = require('../../../server/Auth')
const Logger = require('../../../server/Logger')

describe('Auth - OIDC ID token session storage and logout', () => {
  /** @type {Auth} */
  let auth
  let routes

  beforeEach(async () => {
    global.RouterBasePath = ''
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')

    auth = new Auth()
    routes = { get: {}, post: {} }
    const fakeRouter = {
      get: (path, ...handlers) => {
        routes.get[path] = handlers
      },
      post: (path, ...handlers) => {
        routes.post[path] = handlers
      }
    }
    await auth.initAuthRoutes(fakeRouter)
  })

  afterEach(() => {
    sinon.restore()
  })

  it('stores the PQ ID token on the created session during OIDC callback without setting the openid_id_token cookie', async () => {
    const pqIdToken = `hdr.pay.${'Q'.repeat(6200)}`
    const user = { id: 'user-1', username: 'alice' }

    sinon.stub(auth.oidcAuthStrategy, 'getStrategy').returns({ _sessionKey: 'idp.example' })
    sinon.stub(passport, 'authenticate').callsFake((_strategy, _options, callback) => {
      return () => callback(null, user, { oidcIdToken: pqIdToken })
    })

    const createSessionStub = sinon.stub(auth.tokenManager, 'createTokensAndSession').resolves({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      session: { id: 'session-1' }
    })
    sinon.stub(auth.tokenManager, 'setRefreshTokenCookie')
    sinon.stub(auth, 'getUserLoginResponsePayload').resolves({ user: { token: 'legacy-token' } })

    const req = {
      cookies: { auth_method: 'openid', auth_cb: '/library' },
      query: {},
      session: { 'idp.example': { sso_redirect_uri: 'https://abs.example/auth/openid/callback' } },
      logIn: (loggedInUser, cb) => {
        req.user = loggedInUser
        cb(null)
      }
    }
    const res = {
      locals: {},
      cookie: sinon.spy(),
      redirect: sinon.spy(),
      json: sinon.spy(),
      status: sinon.stub().returnsThis(),
      send: sinon.spy()
    }

    const [callbackMiddleware, successHandler] = routes.get['/auth/openid/callback']
    await new Promise((resolve, reject) => {
      callbackMiddleware(req, res, (err) => {
        if (err) return reject(err)
        Promise.resolve(successHandler(req, res)).then(resolve, reject)
      })
    })

    expect(res.cookie.calledWith('openid_id_token')).to.be.false
    expect(createSessionStub.calledOnceWith(user, req, pqIdToken)).to.be.true
    expect(res.redirect.calledOnce).to.be.true
  })

  it('retrieves the stored OIDC ID token before deleting the session on logout and uses it for id_token_hint', async () => {
    const pqIdToken = `hdr.pay.${'S'.repeat(6200)}`
    const callOrder = []

    const getIdTokenStub = sinon.stub(auth.tokenManager, 'getOidcIdTokenForRefreshToken').callsFake(async () => {
      callOrder.push('getOidcIdToken')
      return pqIdToken
    })
    const invalidateStub = sinon.stub(auth.tokenManager, 'invalidateRefreshToken').callsFake(async () => {
      callOrder.push('invalidateRefreshToken')
      return true
    })
    const endSessionStub = sinon.stub(auth.oidcAuthStrategy, 'getEndSessionUrl').returns(`https://idp.example/logout?id_token_hint=${pqIdToken}`)

    const req = {
      cookies: { refresh_token: 'refresh-1', auth_method: 'openid' },
      headers: {},
      query: {},
      logout: (cb) => cb(null)
    }
    const res = {
      clearCookie: sinon.spy(),
      send: sinon.spy(),
      sendStatus: sinon.spy()
    }

    const [logoutHandler] = routes.post['/logout']
    await logoutHandler(req, res)

    expect(getIdTokenStub.calledOnceWith('refresh-1')).to.be.true
    expect(invalidateStub.calledOnceWith('refresh-1')).to.be.true
    expect(callOrder).to.deep.equal(['getOidcIdToken', 'invalidateRefreshToken'])
    expect(endSessionStub.calledOnceWith(req, pqIdToken, 'openid')).to.be.true
    expect(res.clearCookie.calledWith('openid_id_token')).to.be.true
    expect(res.send.calledOnceWith({ redirect_url: `https://idp.example/logout?id_token_hint=${pqIdToken}` })).to.be.true
  })

  it('falls back to the legacy openid_id_token cookie on logout when no DB token exists and clears the cookie', async () => {
    const legacyIdToken = 'legacy.id.token'

    sinon.stub(auth.tokenManager, 'getOidcIdTokenForRefreshToken').resolves(null)
    sinon.stub(auth.tokenManager, 'invalidateRefreshToken').resolves(true)
    const endSessionStub = sinon.stub(auth.oidcAuthStrategy, 'getEndSessionUrl').returns(`https://idp.example/logout?id_token_hint=${legacyIdToken}`)

    const req = {
      cookies: { refresh_token: 'refresh-legacy', auth_method: 'openid', openid_id_token: legacyIdToken },
      headers: {},
      query: {},
      logout: (cb) => cb(null)
    }
    const res = {
      clearCookie: sinon.spy(),
      send: sinon.spy(),
      sendStatus: sinon.spy()
    }

    const [logoutHandler] = routes.post['/logout']
    await logoutHandler(req, res)

    expect(endSessionStub.calledOnceWith(req, legacyIdToken, 'openid')).to.be.true
    expect(res.clearCookie.calledWith('openid_id_token')).to.be.true
    expect(res.send.calledOnceWith({ redirect_url: `https://idp.example/logout?id_token_hint=${legacyIdToken}` })).to.be.true
  })
})
