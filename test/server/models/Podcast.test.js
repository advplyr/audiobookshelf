const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')

describe('Podcast tag and genre updates', () => {
  /** @type {import('../../../server/models/Podcast')} */
  let podcast

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')

    podcast = await Database.podcastModel.create({ title: 'Test Podcast', tags: [], genres: [] })
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  it('deduplicates case-only tag variants using the newest casing', async () => {
    const hasUpdates = await podcast.updateFromRequest({ tags: ['Space opera', 'Space Opera'] })

    expect(hasUpdates).to.be.true
    expect(podcast.tags).to.deep.equal(['Space Opera'])
    const reloadedPodcast = await Database.podcastModel.findByPk(podcast.id)
    expect(reloadedPodcast.tags).to.deep.equal(['Space Opera'])
  })

  it('deduplicates case-only genre variants using the newest casing', async () => {
    const hasUpdates = await podcast.updateFromRequest({ metadata: { genres: ['Science Fiction', 'Science fiction'] } })

    expect(hasUpdates).to.be.true
    expect(podcast.genres).to.deep.equal(['Science fiction'])
    const reloadedPodcast = await Database.podcastModel.findByPk(podcast.id)
    expect(reloadedPodcast.genres).to.deep.equal(['Science fiction'])
  })
})
