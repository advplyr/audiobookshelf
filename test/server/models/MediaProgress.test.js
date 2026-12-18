const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')

describe('MediaProgress.applyProgressUpdate', () => {
  let book
  let libraryItem
  let user

  before(async () => {
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
  })

  after(async () => {
    if (Database.sequelize) {
      await Database.sequelize.close()
      Database.sequelize = null
    }
  })

  beforeEach(async () => {
    await Database.sequelize.sync({ force: true })
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')

    const library = await Database.libraryModel.create({ name: 'Test Library', mediaType: 'book', settings: {} })
    book = await Database.bookModel.create({ title: 'Test Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    const libraryFolder = await Database.libraryFolderModel.create({ path: '/audiobooks', libraryId: library.id })
    libraryItem = await Database.libraryItemModel.create({
      ino: '12345',
      path: '/audiobooks/test',
      relPath: 'test',
      mediaId: book.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })
    user = await Database.userModel.create({ username: 'testuser', type: 'user', permissions: { accessAllLibraries: true } })
  })

  afterEach(() => {
    sinon.restore()
  })

  const createFinishedProgress = (duration = 1000) =>
    Database.mediaProgressModel.create({
      userId: user.id,
      mediaItemId: book.id,
      mediaItemType: 'book',
      duration,
      currentTime: duration,
      isFinished: true,
      finishedAt: new Date(Date.now() - 60000),
      extraData: { libraryItemId: libraryItem.id, progress: 1 }
    })

  it('preserves explicit currentTime when unmarking isFinished: false', async () => {
    const mp = await createFinishedProgress(1000)
    await mp.applyProgressUpdate({ isFinished: false, currentTime: 300 })
    expect(mp.isFinished).to.be.false
    expect(mp.finishedAt).to.be.null
    expect(mp.currentTime).to.equal(300)
    expect(mp.extraData.progress).to.be.closeTo(0.3, 1e-6)
  })

  it('preserves explicit currentTime: 0 when unmarking isFinished: false', async () => {
    const mp = await createFinishedProgress(1000)
    await mp.applyProgressUpdate({ isFinished: false, currentTime: 0 })
    expect(mp.isFinished).to.be.false
    expect(mp.finishedAt).to.be.null
    expect(mp.currentTime).to.equal(0)
    expect(mp.extraData.progress).to.equal(0)
  })

  it('resets currentTime to 0 when unmarking isFinished: false without currentTime', async () => {
    const mp = await createFinishedProgress(1000)
    await mp.applyProgressUpdate({ isFinished: false })
    expect(mp.isFinished).to.be.false
    expect(mp.finishedAt).to.be.null
    expect(mp.currentTime).to.equal(0)
    expect(mp.extraData.progress).to.equal(0)
  })

  it('does not auto-refinish when isFinished: false is sent inside the finish threshold', async () => {
    const mp = await createFinishedProgress(1000)
    await mp.applyProgressUpdate({ isFinished: false, currentTime: 995, markAsFinishedTimeRemaining: 10 })
    expect(mp.isFinished).to.be.false
    expect(mp.finishedAt).to.be.null
    expect(mp.currentTime).to.equal(995)
  })

  it('does not auto-unfinish when isFinished: true is sent with an earlier currentTime', async () => {
    const mp = await createFinishedProgress(1000)
    await mp.applyProgressUpdate({ isFinished: true, currentTime: 400, markAsFinishedTimeRemaining: 10 })
    expect(mp.isFinished).to.be.true
    expect(mp.currentTime).to.equal(400)
  })
})
