const { expect } = require('chai')
const sinon = require('sinon')
const { Sequelize } = require('sequelize')

const UserController = require('../../../server/controllers/UserController')
const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const SocketAuthority = require('../../../server/SocketAuthority')

describe('UserController - delete', () => {
  beforeEach(() => {
    sinon.stub(Logger, 'error')
  })

  afterEach(() => {
    sinon.restore()
  })

  it('rejects deleting the root user by UUID', async () => {
    const rootUser = { id: 'root-uuid', isRoot: true, username: 'root' }
    const adminUser = { id: 'admin-uuid', isRoot: false, username: 'admin' }
    const fakeRes = { sendStatus: sinon.spy(), json: sinon.spy() }

    await UserController.delete({ user: adminUser, reqUser: rootUser, params: { id: rootUser.id } }, fakeRes)

    expect(fakeRes.sendStatus.calledWith(403)).to.be.true
    expect(fakeRes.json.called).to.be.false
  })
})

describe('UserController - username capitals', () => {
  let alice
  let bob
  let controller
  let res

  const createUser = (username) =>
    Database.userModel.create({
      username,
      pash: 'hash',
      type: 'user',
      isActive: true,
      permissions: Database.userModel.getDefaultPermissionsForUserType('user'),
      bookmarks: [],
      extraData: {}
    })

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    alice = await createUser('Alice')
    bob = await createUser('Bob')

    sinon.stub(Logger, 'info')
    sinon.stub(SocketAuthority, 'adminEmitter')
    sinon.stub(SocketAuthority, 'clientEmitter')
    controller = {
      auth: {
        localAuthStrategy: { hashPassword: async () => 'hash' },
        invalidateJwtSessionsForUser: async () => null
      }
    }
    res = { status: sinon.stub().returnsThis(), send: sinon.spy(), sendStatus: sinon.spy(), json: sinon.spy() }
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.close()
  })

  it('refuses a new user whose name differs only in capitals', async () => {
    await UserController.create.call(controller, { user: bob, body: { username: 'alice', password: 'secret' } }, res)

    expect(res.status.calledWith(400)).to.be.true
    expect(res.send.calledWith('Username already taken')).to.be.true
    expect(await Database.userModel.count()).to.equal(2)
  })

  it("refuses renaming a user to another user's name in different capitals", async () => {
    await UserController.update.call(controller, { user: alice, reqUser: bob, body: { username: 'ALICE' } }, res)

    expect(res.send.calledWith('Username already taken')).to.be.true
    expect((await bob.reload()).username).to.equal('Bob')
  })

  it('lets a user change the capitals in their own name', async () => {
    await UserController.update.call(controller, { user: bob, reqUser: alice, body: { username: 'alice' } }, res)

    expect((await alice.reload()).username).to.equal('alice')
  })
})
