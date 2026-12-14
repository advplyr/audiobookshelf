const { expect } = require('chai')
const sinon = require('sinon')

const PodcastManager = require('../../../server/managers/PodcastManager')
const Logger = require('../../../server/Logger')
const SocketAuthority = require('../../../server/SocketAuthority')
const NotificationManager = require('../../../server/managers/NotificationManager')

describe('PodcastManager', () => {
  let podcastManager

  beforeEach(() => {
    podcastManager = new PodcastManager()
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'warn')
    sinon.stub(SocketAuthority, 'libraryItemEmitter')
    sinon.stub(NotificationManager, 'onRSSFeedFailed')
  })

  afterEach(() => {
    sinon.restore()
  })

  describe('getUpdatedLastEpisodeCheck', () => {
    it('moves forward to the pubDate of the newest feed episode', () => {
      const result = podcastManager.getUpdatedLastEpisodeCheck(Date.parse('2026-12-13T12:00:00Z'), Date.parse('2026-12-14T03:00:00Z'))
      expect(result.toISOString()).to.equal('2026-12-14T03:00:00.000Z')
    })

    it('never moves backwards', () => {
      const result = podcastManager.getUpdatedLastEpisodeCheck(Date.parse('2026-12-14T03:00:00Z'), Date.parse('2026-12-12T05:00:00Z'))
      expect(result.toISOString()).to.equal('2026-12-14T03:00:00.000Z')
    })

    it('never moves past the current time', () => {
      sinon.useFakeTimers(Date.parse('2026-12-14T12:00:00Z'))
      const result = podcastManager.getUpdatedLastEpisodeCheck(Date.parse('2026-12-14T03:00:00Z'), Date.parse('2027-01-01T00:00:00Z'))
      expect(result.toISOString()).to.equal('2026-12-14T12:00:00.000Z')
    })
  })

  describe('runEpisodeCheck', () => {
    function makeLibraryItem(lastEpisodeCheck, latestEpisodePublishedAt = 0) {
      return {
        id: 'li_1',
        media: {
          title: 'Test Podcast',
          lastEpisodeCheck: new Date(lastEpisodeCheck),
          maxNewEpisodesToDownload: 3,
          autoDownloadEpisodes: true,
          getLatestEpisodePublishedAt: () => latestEpisodePublishedAt,
          save: sinon.stub().resolves()
        },
        changed: sinon.stub(),
        save: sinon.stub().resolves()
      }
    }

    it('finds an episode that appears in the feed after a check that ran at its pubDate', async () => {
      // Episode has pubDate 04:00:00 but is not in the feed yet when the check runs at 04:00:07
      const pubDate = Date.parse('2026-12-14T03:00:00Z')
      const libraryItem = makeLibraryItem(Date.parse('2026-12-14T02:00:05Z'))
      const checkStub = sinon.stub(podcastManager, 'checkPodcastForNewEpisodes')
      sinon.stub(podcastManager, 'downloadPodcastEpisodes')

      checkStub.onFirstCall().resolves({ newEpisodes: [], latestFeedEpisodePublishedAt: Date.parse('2026-12-12T05:00:00Z') })
      await podcastManager.runEpisodeCheck(libraryItem)

      // The next check must still look for episodes before 04:00:07
      checkStub.onSecondCall().resolves({ newEpisodes: [{ title: 'New episode', publishedAt: pubDate }], latestFeedEpisodePublishedAt: pubDate })
      await podcastManager.runEpisodeCheck(libraryItem)

      expect(checkStub.secondCall.args[1]).to.be.lessThan(pubDate)
      expect(podcastManager.downloadPodcastEpisodes.calledOnce).to.be.true
      expect(libraryItem.media.lastEpisodeCheck.valueOf()).to.equal(pubDate)
    })

    it('does not look before lastEpisodeCheck when the newest episode was removed from the library', async () => {
      const libraryItem = makeLibraryItem(Date.parse('2026-12-14T03:00:00Z'), Date.parse('2026-12-12T05:00:00Z'))
      const checkStub = sinon.stub(podcastManager, 'checkPodcastForNewEpisodes').resolves({ newEpisodes: [], latestFeedEpisodePublishedAt: Date.parse('2026-12-14T03:00:00Z') })

      await podcastManager.runEpisodeCheck(libraryItem)

      expect(checkStub.firstCall.args[1]).to.equal(Date.parse('2026-12-14T03:00:00Z'))
    })

    it('keeps lastEpisodeCheck when the feed check fails', async () => {
      const lastEpisodeCheck = Date.parse('2026-12-14T03:00:00Z')
      const libraryItem = makeLibraryItem(lastEpisodeCheck)
      sinon.stub(podcastManager, 'checkPodcastForNewEpisodes').resolves(null)

      await podcastManager.runEpisodeCheck(libraryItem)

      expect(libraryItem.media.lastEpisodeCheck.valueOf()).to.equal(lastEpisodeCheck)
    })
  })
})
