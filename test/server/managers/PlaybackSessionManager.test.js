const { expect } = require('chai')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const PlaybackSessionManager = require('../../../server/managers/PlaybackSessionManager')
const PlaybackSession = require('../../../server/objects/PlaybackSession')

describe('PlaybackSessionManager', () => {
  let manager

  beforeEach(() => {
    global.MetadataPath = '/tmp/abs-test-metadata'
    manager = new PlaybackSessionManager()
  })

  afterEach(() => {
    sinon.restore()
  })

  describe('isPlausibleTimeListening', () => {
    const start = 1700000000000

    it('accepts listening time that fits in the duration of the session', () => {
      expect(manager.isPlausibleTimeListening(600, start, start + 600 * 1000)).to.be.true
      expect(manager.isPlausibleTimeListening(0, start, start)).to.be.true
    })

    it('allows one minute of slack', () => {
      expect(manager.isPlausibleTimeListening(660, start, start + 600 * 1000)).to.be.true
      expect(manager.isPlausibleTimeListening(661, start, start + 600 * 1000)).to.be.false
    })

    it('rejects listening time that is longer than the session lasted', () => {
      // 16 minutes of real time reported as 8.4 hours
      expect(manager.isPlausibleTimeListening(30240, start, start + 16 * 60 * 1000)).to.be.false
    })

    it('rejects negative values and values that are not numbers', () => {
      expect(manager.isPlausibleTimeListening(-1, start, start + 1000)).to.be.false
      expect(manager.isPlausibleTimeListening('abc', start, start + 1000)).to.be.false
    })

    it('accepts the value when the times needed for the check are missing', () => {
      expect(manager.isPlausibleTimeListening(30240, null, start)).to.be.true
      expect(manager.isPlausibleTimeListening(30240, start, undefined)).to.be.true
      expect(manager.isPlausibleTimeListening(null, start, start)).to.be.true
    })
  })

  describe('syncLocalSession', () => {
    const start = 1700000000000
    let libraryItem
    let user

    beforeEach(() => {
      libraryItem = {
        id: 'li1',
        libraryId: 'lib1',
        isPodcast: false,
        title: 'Book',
        authorNamesFirstLast: 'Author',
        media: { id: 'book1', oldMetadataToJSON: () => ({}), getPlaybackDuration: () => 36000 }
      }
      user = {
        id: 'user1',
        getMediaProgress: sinon.stub().returns(null),
        createUpdateMediaProgressFromPayload: sinon.stub().resolves({ mediaProgress: null })
      }
      sinon.stub(Database, 'libraryItemModel').get(() => ({ getExpandedById: sinon.stub().resolves(libraryItem) }))
      sinon.stub(Database, 'libraryModel').get(() => ({ findByPk: sinon.stub().resolves({ librarySettings: {} }) }))
      sinon.stub(Database, 'updatePlaybackSession').resolves()
      sinon.stub(Database, 'createPlaybackSession').resolves()
      sinon.stub(Logger, 'warn')
      sinon.stub(Logger, 'info')
      sinon.stub(Logger, 'debug')
    })

    function existingSession(timeListening) {
      const session = new PlaybackSession()
      session.id = 'session1'
      session.userId = 'user1'
      session.libraryItemId = 'li1'
      session.bookId = 'book1'
      session.displayTitle = 'Book'
      session.startedAt = start
      session.updatedAt = start + 30 * 1000
      session.timeListening = timeListening
      session.currentTime = 100
      return session
    }

    function localSessionJson(timeListening, updatedAt) {
      return { id: 'session1', libraryItemId: 'li1', bookId: 'book1', libraryId: 'lib1', displayTitle: 'Book', currentTime: 1180, timeListening, startedAt: start, updatedAt }
    }

    it('keeps the server listening time when the local value is longer than the session lasted', async () => {
      const session = existingSession(30)
      sinon.stub(Database, 'getPlaybackSession').resolves(session)

      const result = await manager.syncLocalSession(user, localSessionJson(30240, start + 16 * 60 * 1000), {})

      expect(result.success).to.be.true
      expect(session.timeListening).to.equal(30)
      expect(session.currentTime).to.equal(1180)
      expect(session.updatedAt).to.equal(start + 16 * 60 * 1000)
      expect(Logger.warn.calledOnce).to.be.true
      expect(Database.updatePlaybackSession.calledOnceWith(session)).to.be.true
    })

    it('takes over the local listening time when it fits in the session', async () => {
      const session = existingSession(30)
      sinon.stub(Database, 'getPlaybackSession').resolves(session)

      await manager.syncLocalSession(user, localSessionJson(950, start + 16 * 60 * 1000), {})

      expect(session.timeListening).to.equal(950)
      expect(Logger.warn.called).to.be.false
    })

    it('limits the listening time of a new local session to the time it lasted', async () => {
      sinon.stub(Database, 'getPlaybackSession').resolves(null)

      await manager.syncLocalSession(user, localSessionJson(30240, start + 16 * 60 * 1000), {})

      const created = Database.createPlaybackSession.firstCall.args[0]
      expect(created.timeListening).to.equal(960)
      expect(Logger.warn.calledOnce).to.be.true
    })
  })
})
