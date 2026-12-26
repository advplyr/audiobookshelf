const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')

describe('MediaProgress applyProgressUpdate', () => {
  /** @type {import('../../../server/models/MediaProgress')} */
  let mediaProgress

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')

    const user = await Database.userModel.create({ username: 'testuser', type: 'user', isActive: true })
    const book = await Database.bookModel.create({ title: 'Test Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    mediaProgress = await Database.mediaProgressModel.create({
      userId: user.id,
      mediaItemId: book.id,
      mediaItemType: 'book',
      duration: 1000,
      currentTime: 10,
      isFinished: false,
      extraData: { progress: 0.01 }
    })
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  // A server behind UTC stored the date shifted by its UTC offset
  for (const timeZone of ['UTC', 'America/Los_Angeles', 'Asia/Tokyo']) {
    it(`sets updatedAt to lastUpdate (TZ=${timeZone})`, async () => {
      const originalTimeZone = process.env.TZ
      process.env.TZ = timeZone
      try {
        const lastUpdate = Date.now() - 60000

        const result = await mediaProgress.applyProgressUpdate({ currentTime: 20, lastUpdate })

        expect(result.updatedAt.valueOf()).to.equal(lastUpdate)
        expect(result.getOldMediaProgress().lastUpdate).to.equal(lastUpdate)
        const saved = await Database.mediaProgressModel.findByPk(mediaProgress.id)
        expect(saved.currentTime).to.equal(20)
        expect(saved.updatedAt.valueOf()).to.equal(lastUpdate)
        // Stored in UTC like other saves, so SQL compares and sorts it correctly
        const [[row]] = await Database.sequelize.query('SELECT "updatedAt" FROM "mediaProgresses" WHERE "id" = :id', { replacements: { id: mediaProgress.id } })
        expect(row.updatedAt).to.match(/\+00:00$/)
      } finally {
        if (originalTimeZone === undefined) delete process.env.TZ
        else process.env.TZ = originalTimeZone
      }
    })
  }
})
