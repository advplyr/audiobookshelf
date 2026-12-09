const { expect } = require('chai')
const sinon = require('sinon')
const PodcastManager = require('../../../server/managers/PodcastManager')
const SocketAuthority = require('../../../server/SocketAuthority')
const Database = require('../../../server/Database')
const LibraryFile = require('../../../server/objects/files/LibraryFile')

describe('PodcastManager', function () {
  describe('scanAddPodcastEpisodeAudioFile', function () {
    let originalClients
    let podcastManager
    let libraryItem

    function addClient(id, canAccess) {
      const client = {
        id,
        socket: { emit: sinon.stub() },
        user: { checkCanAccessLibraryItem: sinon.spy(canAccess) }
      }
      SocketAuthority.clients[id] = client
      return client
    }

    beforeEach(function () {
      originalClients = SocketAuthority.clients
      SocketAuthority.clients = {}

      libraryItem = {
        id: 'li1',
        libraryFiles: [],
        changed: sinon.stub(),
        save: sinon.stub().resolves(),
        media: {
          id: 'p1',
          numEpisodes: 1,
          podcastEpisodes: [],
          save: sinon.stub().resolves()
        },
        toOldJSONExpanded: sinon.spy(() => ({ id: 'li1', expanded: true }))
      }
      const podcastEpisode = { id: 'ep1', toOldJSONExpanded: () => ({ id: 'ep1', libraryItemId: 'li1' }) }

      // Model accessors on Database are getters
      sinon.stub(Database, 'libraryItemModel').get(() => ({ getExpandedById: sinon.stub().resolves(libraryItem) }))
      sinon.stub(Database, 'podcastEpisodeModel').get(() => ({ createFromRssPodcastEpisode: sinon.stub().resolves(podcastEpisode) }))

      sinon.stub(LibraryFile.prototype, 'setDataFromPath').resolves()
      sinon.stub(LibraryFile.prototype, 'toJSON').returns({ ino: '1', metadata: { size: 100 } })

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

    it('emits item_updated and episode_added only to clients that can access the item, reusing one serialized item', async function () {
      const allowed = addClient('s1', () => true)
      const denied = addClient('s2', () => false)

      const added = await podcastManager.scanAddPodcastEpisodeAudioFile()

      expect(added).to.be.true
      expect(libraryItem.toOldJSONExpanded.callCount).to.equal(1)
      const libraryItemJson = libraryItem.toOldJSONExpanded.firstCall.returnValue

      expect(allowed.socket.emit.callCount).to.equal(2)
      expect(allowed.socket.emit.firstCall.args).to.deep.equal(['item_updated', libraryItemJson])
      const [evt, episodePayload] = allowed.socket.emit.secondCall.args
      expect(evt).to.equal('episode_added')
      expect(episodePayload.id).to.equal('ep1')
      expect(episodePayload.libraryItem).to.equal(libraryItemJson)

      expect(denied.socket.emit.called).to.be.false
    })
  })
})
