const { expect } = require('chai')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const SessionController = require('../../../server/controllers/SessionController')
const ServerSettings = require('../../../server/objects/settings/ServerSettings')

describe('SessionController.getCount', () => {
  let originalSequelize
  let originalServerSettings
  let originalMetadataPath

  beforeEach(() => {
    originalSequelize = Database.sequelize
    originalServerSettings = Database.serverSettings
    originalMetadataPath = global.MetadataPath
    global.MetadataPath = '/tmp/audiobookshelf-settings-tests'
    Database.sequelize = {
      models: {
        playbackSession: {
          findAll: sinon.stub().resolves([])
        }
      }
    }
  })

  afterEach(() => {
    Database.sequelize = originalSequelize
    Database.serverSettings = originalServerSettings
    global.MetadataPath = originalMetadataPath
    sinon.restore()
  })

  it('keeps count access admin-only by default', async () => {
    const settings = new ServerSettings()
    Database.serverSettings = settings
    const req = { user: { isAdminOrUp: false, username: 'listener' } }
    const res = { sendStatus: sinon.spy(), json: sinon.spy() }
    const playbackSessionManager = { sessions: [] }

    await SessionController.getCount.call({ playbackSessionManager }, req, res)

    expect(res.sendStatus.calledOnceWithExactly(404)).to.be.true
    expect(res.json.called).to.be.false
    expect(Database.playbackSessionModel.findAll.called).to.be.false
  })

  it('returns only counts and deduplicates recent local and open playback sessions', async () => {
    const settings = new ServerSettings()
    settings.update({ listeningActivityVisibleTo: 'allUsers' })
    Database.serverSettings = settings
    const now = Date.now()
    Database.playbackSessionModel.findAll.resolves([
      { userId: 'local-user-1' },
      { userId: 'local-user-1' },
      { userId: 'shared-user' },
      { userId: null }
    ])
    const playbackSessionManager = {
      sessions: [
        { userId: 'shared-user', updatedAt: now - 1000 },
        { userId: 'stream-user', updatedAt: now - 1000 },
        { userId: 'paused-user', updatedAt: now - 3 * 60 * 1000 },
        { userId: 'skew-user', updatedAt: now + 1000 }
      ]
    }
    const req = { user: { isAdminOrUp: false, username: 'listener' } }
    const res = { sendStatus: sinon.spy(), json: sinon.spy() }

    await SessionController.getCount.call({ playbackSessionManager }, req, res)

    expect(res.sendStatus.called).to.be.false
    expect(res.json.calledOnceWithExactly({ listening: 4, openSessions: 4 })).to.be.true
    expect(Object.keys(res.json.firstCall.args[0])).to.deep.equal(['listening', 'openSessions'])
    expect(Database.playbackSessionModel.findAll.calledOnce).to.be.true
  })

  it('allows admins to read counts while the setting remains admin-only', async () => {
    Database.serverSettings = new ServerSettings()
    const req = { user: { isAdminOrUp: true, username: 'admin' } }
    const res = { sendStatus: sinon.spy(), json: sinon.spy() }
    const playbackSessionManager = { sessions: [] }

    await SessionController.getCount.call({ playbackSessionManager }, req, res)

    expect(res.sendStatus.called).to.be.false
    expect(res.json.calledOnceWithExactly({ listening: 0, openSessions: 0 })).to.be.true
  })

  it('returns 500 if querying recent playback sessions fails', async () => {
    Database.serverSettings = new ServerSettings()
    Database.playbackSessionModel.findAll.rejects(new Error('SQLite busy'))
    const req = { user: { isAdminOrUp: true, username: 'admin' } }
    const res = { sendStatus: sinon.spy(), json: sinon.spy() }
    const playbackSessionManager = { sessions: [] }

    await SessionController.getCount.call({ playbackSessionManager }, req, res)

    expect(res.sendStatus.calledOnceWithExactly(500)).to.be.true
    expect(res.json.called).to.be.false
  })
})

describe('ServerSettings.listeningActivityVisibleTo', () => {
  let originalMetadataPath

  before(() => {
    originalMetadataPath = global.MetadataPath
    global.MetadataPath = '/tmp/audiobookshelf-settings-tests'
  })

  after(() => {
    global.MetadataPath = originalMetadataPath
  })

  it('defaults to admins, normalizes invalid values, and accepts only supported visibility options', () => {
    const settings = new ServerSettings()

    expect(settings.listeningActivityVisibleTo).to.equal('admins')
    expect(settings.update({ listeningActivityVisibleTo: 'allUsers' })).to.be.true
    expect(settings.listeningActivityVisibleTo).to.equal('allUsers')
    expect(settings.toJSONForBrowser().listeningActivityVisibleTo).to.equal('allUsers')
    expect(settings.update({ listeningActivityVisibleTo: 'everyone' })).to.be.false
    expect(settings.listeningActivityVisibleTo).to.equal('allUsers')

    const invalidConstructed = new ServerSettings({ listeningActivityVisibleTo: 'unauthenticated' })
    expect(invalidConstructed.listeningActivityVisibleTo).to.equal('admins')
  })
})

describe('SessionController.getCount with a real database', () => {
  let original

  beforeEach(async () => {
    original = { sequelize: Database.sequelize, settings: Database.serverSettings, path: global.MetadataPath, global: global.ServerSettings }
    global.MetadataPath = '/tmp/audiobookshelf-settings-tests'
    global.ServerSettings = {}
    const { Sequelize } = require('sequelize')
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    Database.serverSettings = new ServerSettings()
  })

  afterEach(async () => {
    await Database.sequelize.close()
    Database.sequelize = original.sequelize
    Database.serverSettings = original.settings
    global.MetadataPath = original.path
    global.ServerSettings = original.global
  })

  it('counts a recently saved session', async () => {
    const user = await Database.userModel.create({ username: 'listener', type: 'user' })
    await Database.playbackSessionModel.create({ userId: user.id })
    const res = { sendStatus: sinon.spy(), json: sinon.spy() }

    await SessionController.getCount.call({ playbackSessionManager: { sessions: [] } }, { user: { isAdminOrUp: true } }, res)

    expect(res.json.calledOnceWithExactly({ listening: 1, openSessions: 0 })).to.be.true
  })
})
