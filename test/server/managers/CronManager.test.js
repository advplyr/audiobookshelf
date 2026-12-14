const { expect } = require('chai')
const sinon = require('sinon')

const cron = require('../../../server/libs/nodeCron')
const Logger = require('../../../server/Logger')
const Database = require('../../../server/Database')
const LibraryScanner = require('../../../server/scanner/LibraryScanner')
const ShareManager = require('../../../server/managers/ShareManager')
const CronManager = require('../../../server/managers/CronManager')

describe('CronManager async error handling (#5847)', () => {
  afterEach(() => {
    sinon.restore()
  })

  it('initOpenSessionCleanupCron isolates errors across all four cleanup tasks', async () => {
    sinon.stub(Logger, 'debug')
    const errLogStub = sinon.stub(Logger, 'error')
    let scheduledCb
    sinon.stub(cron, 'schedule').callsFake((_expr, cb) => {
      scheduledCb = cb
      return { stop: sinon.spy() }
    })
    const shareStub = sinon.stub(ShareManager, 'closeStaleOpenShareSessions').rejects(new Error('share err'))
    const playbackStub = sinon.stub().rejects(new Error('playback err'))
    const sessionStub = sinon.stub(Database, 'cleanupExpiredSessions').rejects(new Error('SQLITE_BUSY'))
    const apiKeyStub = sinon.stub(Database, 'deactivateExpiredApiKeys').rejects(new Error('apikey err'))

    const cm = new CronManager({}, { closeStaleOpenSessions: playbackStub })
    cm.initOpenSessionCleanupCron()

    await scheduledCb()
    expect(shareStub.calledOnce).to.equal(true)
    expect(playbackStub.calledOnce).to.equal(true)
    expect(sessionStub.calledOnce).to.equal(true)
    expect(apiKeyStub.calledOnce).to.equal(true)
    expect(errLogStub.callCount).to.equal(4)
  })

  it('startCronForLibrary skips invalid cron expressions and catches DB/scan errors', async () => {
    sinon.stub(Logger, 'debug')
    const errLogStub = sinon.stub(Logger, 'error')
    let scheduledCb
    const scheduleStub = sinon.stub(cron, 'schedule').callsFake((_expr, cb) => {
      scheduledCb = cb
      return { stop: sinon.spy() }
    })

    const cm = new CronManager({}, {})
    cm.startCronForLibrary({ id: 'bad-lib', name: 'Bad', settings: { autoScanCronExpression: 'invalid-cron' } })
    expect(scheduleStub.called).to.equal(false)
    expect(errLogStub.calledOnce).to.equal(true)

    const fakeLibrary = { id: 'lib-1', name: 'Books', settings: { autoScanCronExpression: '0 * * * *' } }
    const findStub = sinon.stub().resolves(fakeLibrary)
    sinon.stub(Database, 'libraryModel').get(() => ({
      findByIdWithFolders: findStub
    }))
    sinon.stub(LibraryScanner, 'scan').rejects(new Error('scan failed'))

    cm.startCronForLibrary(fakeLibrary)
    await scheduledCb()
    expect(errLogStub.calledWith(sinon.match('Library scan cron failed for lib-1'))).to.equal(true)

    findStub.resolves(null)
    await scheduledCb()
    expect(errLogStub.calledWith(sinon.match('Library not found for scan cron lib-1'))).to.equal(true)

    findStub.rejects(new Error('db failure'))
    await scheduledCb()
    expect(errLogStub.callCount).to.equal(4)
  })

  it('executePodcastCron isolates item failures, removes empty crons, and clears executing flag', async () => {
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'info')
    const errLogStub = sinon.stub(Logger, 'error')
    const getExpandedStub = sinon.stub()
    getExpandedStub.withArgs('li-1').rejects(new Error('db error'))
    getExpandedStub.withArgs('li-2').resolves({ id: 'li-2' })
    sinon.stub(Database, 'libraryItemModel').get(() => ({
      getExpandedById: getExpandedStub
    }))

    const runEpisodeCheck = sinon.stub().rejects(new Error('rss failure'))
    const cm = new CronManager({ runEpisodeCheck }, {})
    const stopSpy = sinon.spy()
    cm.podcastCrons = [{ expression: '0 * * * *', libraryItemIds: ['li-1', 'li-2'], task: { stop: stopSpy } }]

    await cm.executePodcastCron('0 * * * *')
    expect(runEpisodeCheck.calledOnce).to.equal(true)
    expect(errLogStub.callCount).to.equal(2)
    expect(cm.podcastCronExpressionsExecuting).to.deep.equal([])
  })

  it('executePodcastCron stops and removes cron when all items disable auto-download', async () => {
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'info')
    sinon.stub(Database, 'libraryItemModel').get(() => ({
      getExpandedById: sinon.stub().resolves({ id: 'li-1' })
    }))

    const cm = new CronManager({ runEpisodeCheck: sinon.stub().resolves(false) }, {})
    const stopSpy = sinon.spy()
    cm.podcastCrons = [{ expression: '0 * * * *', libraryItemIds: ['li-1'], task: { stop: stopSpy } }]

    await cm.executePodcastCron('0 * * * *')
    expect(stopSpy.calledOnce).to.equal(true)
    expect(cm.podcastCrons).to.deep.equal([])
    expect(cm.podcastCronExpressionsExecuting).to.deep.equal([])
  })
})
