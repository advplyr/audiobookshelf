const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')

describe('Podcast.createFromRequest', () => {
  beforeEach(async () => {
    global.ServerSettings = { podcastEpisodeSchedule: '0 * * * *' }
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  /**
   * Create a podcast and return its episode limits as stored in the database
   */
  const createAndReload = async (payload) => {
    const podcast = await Database.podcastModel.createFromRequest({ metadata: { title: 'Test Podcast' }, ...payload })
    const { maxEpisodesToKeep, maxNewEpisodesToDownload } = await Database.podcastModel.findByPk(podcast.id)
    return { maxEpisodesToKeep, maxNewEpisodesToDownload }
  }

  it('stores the episode limits from the payload', async () => {
    expect(await createAndReload({ maxEpisodesToKeep: 7, maxNewEpisodesToDownload: 5 })).to.deep.equal({ maxEpisodesToKeep: 7, maxNewEpisodesToDownload: 5 })
  })

  it('stores 0 as a valid limit', async () => {
    expect(await createAndReload({ maxEpisodesToKeep: 0, maxNewEpisodesToDownload: 0 })).to.deep.equal({ maxEpisodesToKeep: 0, maxNewEpisodesToDownload: 0 })
  })

  it('uses the defaults when the limits are missing or not numbers', async () => {
    const defaults = { maxEpisodesToKeep: 0, maxNewEpisodesToDownload: 3 }
    expect(await createAndReload({})).to.deep.equal(defaults)
    expect(await createAndReload({ maxEpisodesToKeep: '7', maxNewEpisodesToDownload: null })).to.deep.equal(defaults)
  })
})
