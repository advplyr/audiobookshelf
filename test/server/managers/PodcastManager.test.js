const { expect } = require('chai')
const sinon = require('sinon')
const PodcastManager = require('../../../server/managers/PodcastManager')
const SocketAuthority = require('../../../server/SocketAuthority')
const Database = require('../../../server/Database')
const NotificationManager = require('../../../server/managers/NotificationManager')
const LibraryFile = require('../../../server/objects/files/LibraryFile')
const { ApiVersion } = require('../../../server/utils/constants')

describe('PodcastManager', function () {
  describe('scanAddPodcastEpisodeAudioFile', function () {
    let originalClients
    let podcastManager
    let libraryItem
    let podcastEpisode
    const libraryFileJson = { ino: '1', metadata: { size: 100 } }

    function addClient(id, canAccess = () => true, apiVersion = ApiVersion.Legacy) {
      const client = {
        id,
        apiVersion,
        socket: { emit: sinon.stub() },
        user: { checkCanAccessLibraryItem: sinon.spy(canAccess) }
      }
      SocketAuthority.clients[id] = client
      return client
    }

    /** @returns {Object<string, any>} emitted payloads keyed by event name */
    function emittedPayloads(client) {
      return Object.fromEntries(client.socket.emit.getCalls().map((call) => call.args))
    }

    beforeEach(function () {
      originalClients = SocketAuthority.clients
      SocketAuthority.clients = {}

      libraryItem = {
        id: 'li1',
        libraryId: 'lib1',
        libraryFiles: [],
        changed: sinon.stub(),
        save: sinon.stub().resolves(),
        media: {
          id: 'p1',
          numEpisodes: 1,
          podcastEpisodes: [],
          save: sinon.stub().resolves()
        },
        toOldJSONExpanded: sinon.spy(() => ({ id: 'li1', expanded: true })),
        toOldJSONMinified: sinon.spy(() => ({ id: 'li1', minified: true }))
      }
      podcastEpisode = { id: 'ep1', publishedAt: 2, toOldJSONExpanded: () => ({ id: 'ep1', libraryItemId: 'li1' }) }

      // Model accessors on Database are getters
      sinon.stub(Database, 'libraryItemModel').get(() => ({ getExpandedById: sinon.stub().resolves(libraryItem) }))
      sinon.stub(Database, 'podcastEpisodeModel').get(() => ({ createFromRssPodcastEpisode: sinon.stub().resolves(podcastEpisode) }))

      sinon.stub(LibraryFile.prototype, 'setDataFromPath').resolves()
      sinon.stub(LibraryFile.prototype, 'toJSON').returns(libraryFileJson)

      podcastManager = new PodcastManager()
      sinon.stub(podcastManager, 'probeAudioFile').resolves({ ino: '1' })
      podcastManager.currentDownload = {
        libraryItem: { id: 'li1' },
        targetPath: '/podcasts/p1/ep1.mp3',
        targetRelPath: 'ep1.mp3',
        rssPodcastEpisode: {},
        isAutoDownload: false
      }
    })

    afterEach(function () {
      SocketAuthority.clients = originalClients
      sinon.restore()
    })

    it('emits item_updated and episode_added only to clients that can access the item, serializing the item once', async function () {
      const allowed = addClient('s1', () => true)
      const denied = addClient('s2', () => false)

      const added = await podcastManager.scanAddPodcastEpisodeAudioFile()

      expect(added).to.be.true
      expect(libraryItem.toOldJSONExpanded.callCount).to.equal(1)
      expect(libraryItem.toOldJSONMinified.callCount).to.equal(1)
      expect(allowed.socket.emit.getCalls().map((call) => call.args[0])).to.deep.equal(['item_updated', 'episode_added'])
      expect(denied.socket.emit.called).to.be.false
    })

    it('sends legacy clients the expanded item in item_updated and episode_added', async function () {
      const legacy = addClient('s1')

      await podcastManager.scanAddPodcastEpisodeAudioFile()

      const libraryItemExpanded = libraryItem.toOldJSONExpanded.firstCall.returnValue
      const payloads = emittedPayloads(legacy)
      expect(payloads.item_updated).to.equal(libraryItemExpanded)
      expect(payloads.episode_added).to.deep.equal({ id: 'ep1', libraryItemId: 'li1', libraryItem: libraryItemExpanded })
      expect(payloads.episode_added.libraryItem).to.equal(libraryItemExpanded)
    })

    it('sends v3 clients the minified item in item_updated, and the episode with its libraryId and new library file in episode_added', async function () {
      const v3 = addClient('s1', undefined, ApiVersion.V3)

      await podcastManager.scanAddPodcastEpisodeAudioFile()

      const libraryItemMinified = libraryItem.toOldJSONMinified.firstCall.returnValue
      const payloads = emittedPayloads(v3)
      expect(payloads.item_updated).to.equal(libraryItemMinified)
      expect(payloads.episode_added).to.deep.equal({ id: 'ep1', libraryItemId: 'li1', libraryId: 'lib1', libraryFile: libraryFileJson })
    })

    it('does not send episodes_removed when no episode was removed', async function () {
      const legacy = addClient('s1')
      const v3 = addClient('s2', undefined, ApiVersion.V3)

      await podcastManager.scanAddPodcastEpisodeAudioFile()

      expect(emittedPayloads(legacy)).to.not.have.property('episodes_removed')
      expect(emittedPayloads(v3)).to.not.have.property('episodes_removed')
    })

    it('sends v3 clients episodes_removed when the oldest episode was removed, keeping item_updated minified', async function () {
      const oldEpisode = { id: 'ep0', publishedAt: 1, audioFile: { ino: '0' }, destroy: sinon.stub().resolves() }
      libraryItem.media.podcastEpisodes = [oldEpisode]
      libraryItem.media.maxEpisodesToKeep = 1
      libraryItem.libraryFiles = [{ ino: '0', metadata: { size: 50 } }]
      podcastManager.currentDownload.isAutoDownload = true
      sinon.stub(podcastManager, 'getRemoveOldestEpisode').resolves(oldEpisode)
      sinon.stub(Database, 'playlistModel').get(() => ({ removeMediaItemsFromPlaylists: sinon.stub().resolves() }))
      sinon.stub(Database, 'mediaProgressModel').get(() => ({ destroy: sinon.stub().resolves() }))
      sinon.stub(NotificationManager, 'onPodcastEpisodeDownloaded')
      const legacy = addClient('s1')
      const v3 = addClient('s2', undefined, ApiVersion.V3)

      await podcastManager.scanAddPodcastEpisodeAudioFile()

      expect(oldEpisode.destroy.calledOnce).to.be.true
      const libraryItemMinified = libraryItem.toOldJSONMinified.firstCall.returnValue

      const v3Payloads = emittedPayloads(v3)
      expect(v3.socket.emit.getCalls().map((call) => call.args[0])).to.deep.equal(['item_updated', 'episode_added', 'episodes_removed'])
      expect(v3Payloads.item_updated).to.equal(libraryItemMinified)
      expect(v3Payloads.episode_added).to.not.have.property('libraryItem')
      expect(v3Payloads.episodes_removed).to.deep.equal({ libraryItemId: 'li1', libraryId: 'lib1', episodes: [{ id: 'ep0', libraryFileIno: '0' }] })

      // Legacy clients get the removal through the expanded item_updated, and no episodes_removed
      const legacyPayloads = emittedPayloads(legacy)
      expect(legacyPayloads.item_updated).to.equal(libraryItem.toOldJSONExpanded.firstCall.returnValue)
      expect(legacyPayloads).to.not.have.property('episodes_removed')
    })
  })
  describe('episode checks', function () {
    let podcastManager
    let libraryItem
    let emitStub

    beforeEach(function () {
      libraryItem = {
        id: 'li1',
        changed: sinon.stub(),
        save: sinon.stub().resolves(),
        media: {
          title: 'Podcast',
          autoDownloadEpisodes: true,
          getLatestEpisodePublishedAt: () => 0,
          save: sinon.stub().resolves()
        }
      }
      emitStub = sinon.stub(SocketAuthority, 'libraryItemEmitter')
      podcastManager = new PodcastManager()
      sinon.stub(podcastManager, 'checkPodcastForNewEpisodes').resolves([])
    })

    afterEach(function () {
      sinon.restore()
    })

    it('runEpisodeCheck sends v3 clients the minified item', async function () {
      await podcastManager.runEpisodeCheck(libraryItem)

      expect(emitStub.calledOnceWith('item_updated', libraryItem, { v3: 'minified' })).to.be.true
    })

    it('checkAndDownloadNewEpisodes sends v3 clients the minified item', async function () {
      await podcastManager.checkAndDownloadNewEpisodes(libraryItem, 3)

      expect(emitStub.calledOnceWith('item_updated', libraryItem, { v3: 'minified' })).to.be.true
    })
  })
})
