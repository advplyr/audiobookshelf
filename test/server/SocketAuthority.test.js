const { expect } = require('chai')
const sinon = require('sinon')

const Database = require('../../server/Database')
const jwt = require('../../server/libs/jsonwebtoken')

// Reload both modules together so the TokenManager class whose secret we set is the one SocketAuthority uses
function loadSocketAuthority() {
  delete require.cache[require.resolve('../../server/SocketAuthority')]
  delete require.cache[require.resolve('../../server/auth/TokenManager')]
  const SocketAuthority = require('../../server/SocketAuthority')
  const TokenManager = require('../../server/auth/TokenManager')
  return { SocketAuthority, TokenManager }
}

describe('SocketAuthority', () => {
  const secret = 'test-jwt-secret'
  const userId = 'user-uuid-1'

  let SocketAuthority
  let TokenManager
  let tokenManager
  let socket
  let user
  let userModel

  beforeEach(() => {
    ;({ SocketAuthority, TokenManager } = loadSocketAuthority())
    TokenManager.TokenSecret = secret
    tokenManager = new TokenManager()

    socket = { id: 'socket-1', emit: sinon.spy() }
    SocketAuthority.clients[socket.id] = { id: socket.id, socket, connected_at: Date.now() }
    SocketAuthority.Server = { playbackSessionManager: { sessions: [] } }
    sinon.stub(SocketAuthority, 'adminEmitter')

    user = {
      id: userId,
      username: 'testuser',
      isActive: true,
      isAdminOrUp: false,
      toJSONForPublic: () => ({ id: userId }),
      save: sinon.stub().resolves()
    }
    userModel = {
      getUserById: sinon.stub().resolves(user),
      getUserByIdOrOldId: sinon.stub().resolves(user)
    }
    sinon.stub(Database, 'userModel').get(() => userModel)
  })

  afterEach(() => {
    sinon.restore()
  })

  describe('authenticateSocket', () => {
    it('authenticates a socket with a socket ticket', async () => {
      await SocketAuthority.authenticateSocket(socket, tokenManager.generateSocketTicket(user))

      expect(SocketAuthority.clients[socket.id].user).to.equal(user)
      expect(socket.emit.calledWith('init', { userId, username: 'testuser' })).to.be.true
      expect(socket.emit.calledWith('auth_failed')).to.be.false
    })

    it('rejects an expired socket ticket', async () => {
      const expired = jwt.sign({ userId, type: 'socket', exp: Math.floor(Date.now() / 1000) - 10 }, secret)

      await SocketAuthority.authenticateSocket(socket, expired)

      expect(socket.emit.calledWith('auth_failed', { message: 'Token expired' })).to.be.true
      expect(SocketAuthority.clients[socket.id].user).to.be.undefined
    })

    it('rejects a socket ticket signed with another secret', async () => {
      const forged = jwt.sign({ userId, type: 'socket' }, 'other-secret', { expiresIn: 60 })

      await SocketAuthority.authenticateSocket(socket, forged)

      expect(socket.emit.calledWith('auth_failed', { message: 'Invalid token' })).to.be.true
      expect(SocketAuthority.clients[socket.id].user).to.be.undefined
    })

    it('rejects a socket ticket for a missing user', async () => {
      userModel.getUserById.resolves(null)

      await SocketAuthority.authenticateSocket(socket, tokenManager.generateSocketTicket(user))

      expect(socket.emit.calledWith('auth_failed', { message: 'Invalid token' })).to.be.true
    })

    it('rejects a socket ticket for an inactive user', async () => {
      user.isActive = false

      await SocketAuthority.authenticateSocket(socket, tokenManager.generateSocketTicket(user))

      expect(socket.emit.calledWith('auth_failed', { message: 'Invalid user' })).to.be.true
      expect(SocketAuthority.clients[socket.id].user).to.be.undefined
    })

    it('still authenticates with an access token', async () => {
      await SocketAuthority.authenticateSocket(socket, tokenManager.generateTempAccessToken(user))

      expect(SocketAuthority.clients[socket.id].user).to.equal(user)
      expect(socket.emit.calledWith('init')).to.be.true
    })

    it('rejects a refresh token', async () => {
      await SocketAuthority.authenticateSocket(socket, tokenManager.generateRefreshToken(user))

      expect(socket.emit.calledWith('auth_failed', { message: 'Invalid token' })).to.be.true
      expect(SocketAuthority.clients[socket.id].user).to.be.undefined
    })
  })
})
