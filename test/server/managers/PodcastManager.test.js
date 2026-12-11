const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const PodcastManager = require('../../../server/managers/PodcastManager')
const NotificationManager = require('../../../server/managers/NotificationManager')
const Logger = require('../../../server/Logger')
const SocketAuthority = require('../../../server/SocketAuthority')
const LibraryFile = require('../../../server/objects/files/LibraryFile')
const FileMetadata = require('../../../server/objects/metadata/FileMetadata')

/**
 * Build an RSS feed episode shaped like the output of getPodcastFeed().
 *
 * @param {object} [overrides]
 * @returns {object}
 */
function createRssPodcastEpisode(overrides = {}) {
  return {
    title: 'Episode 1',
    subtitle: 'Subtitle 1',
    description: '<p>Description 1</p>',
    pubDate: 'Mon, 01 Jan 2024 00:00:00 GMT',
    episodeType: 'full',
    season: '1',
    episode: '1',
    author: 'Author',
    duration: '01:00:00',
    durationSeconds: 3600,
    explicit: '',
    publishedAt: Date.UTC(2024, 0, 1),
    enclosure: { url: 'https://example.com/episode1.mp3', type: 'audio/mpeg', length: '1024' },
    guid: 'guid-1',
    chaptersUrl: '',
    chaptersType: '',
    chapters: [],
    ...overrides
  }
}

describe('PodcastManager feed episode cache', () => {
  let podcastManager
  let library
  let libraryFolder
  let podcast
  let libraryItem

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')

    podcastManager = new PodcastManager()

    library = await Database.libraryModel.create({ name: 'Podcasts', mediaType: 'podcast' })
    libraryFolder = await Database.libraryFolderModel.create({ path: '/podcasts', libraryId: library.id })
    podcast = await Database.podcastModel.create({ title: 'A Podcast', explicit: false, tags: [], genres: [] })
    libraryItem = await Database.libraryItemModel.create({
      path: '/podcasts/a-podcast',
      libraryFiles: [],
      mediaId: podcast.id,
      mediaType: 'podcast',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  function getPodcastLibraryItem() {
    return { id: libraryItem.id, media: { id: podcast.id, title: podcast.title } }
  }

  describe('syncPodcastFeedEpisodes', () => {
    it('inserts new feed episodes keyed on podcast and enclosure URL', async () => {
      await podcastManager.syncPodcastFeedEpisodes(getPodcastLibraryItem(), [
        createRssPodcastEpisode(),
        createRssPodcastEpisode({
          title: 'Episode 2',
          guid: 'guid-2',
          durationSeconds: 90.4,
          publishedAt: Date.UTC(2024, 0, 2),
          enclosure: { url: 'https://example.com/episode2.mp3', type: 'audio/ogg', length: '2048' }
        })
      ])

      const rows = await Database.podcastFeedEpisodeModel.findAll({ order: [['enclosureURL', 'ASC']] })
      expect(rows).to.have.lengthOf(2)

      expect(rows[0].podcastId).to.equal(podcast.id)
      expect(rows[0].guid).to.equal('guid-1')
      expect(rows[0].enclosureURL).to.equal('https://example.com/episode1.mp3')
      expect(String(rows[0].enclosureSize)).to.equal('1024')
      expect(rows[0].enclosureType).to.equal('audio/mpeg')
      expect(rows[0].title).to.equal('Episode 1')
      expect(rows[0].subtitle).to.equal('Subtitle 1')
      expect(rows[0].description).to.equal('<p>Description 1</p>')
      expect(rows[0].publishedAt.valueOf()).to.equal(Date.UTC(2024, 0, 1))
      expect(rows[0].season).to.equal('1')
      expect(rows[0].episode).to.equal('1')
      expect(rows[0].episodeType).to.equal('full')
      expect(rows[0].duration).to.equal(3600)
      expect(rows[0].podcastEpisodeId).to.be.null

      expect(rows[1].guid).to.equal('guid-2')
      expect(rows[1].duration).to.equal(90)
    })

    it('updates existing rows without deleting items rotated out of the feed', async () => {
      await podcastManager.syncPodcastFeedEpisodes(getPodcastLibraryItem(), [
        createRssPodcastEpisode(),
        createRssPodcastEpisode({ title: 'Episode 2', guid: 'guid-2', enclosure: { url: 'https://example.com/episode2.mp3', type: 'audio/mpeg', length: '2048' } })
      ])

      await podcastManager.syncPodcastFeedEpisodes(getPodcastLibraryItem(), [
        createRssPodcastEpisode({ title: 'Episode 1 Updated', subtitle: 'Updated subtitle', durationSeconds: 120 }),
        createRssPodcastEpisode({ title: 'Episode 3', guid: 'guid-3', enclosure: { url: 'https://example.com/episode3.mp3', type: 'audio/mpeg', length: '3072' } })
      ])

      const rows = await Database.podcastFeedEpisodeModel.findAll({ order: [['enclosureURL', 'ASC']] })
      expect(rows).to.have.lengthOf(3)
      expect(rows.map((row) => row.enclosureURL)).to.deep.equal([
        'https://example.com/episode1.mp3',
        'https://example.com/episode2.mp3',
        'https://example.com/episode3.mp3'
      ])
      expect(rows[0].title).to.equal('Episode 1 Updated')
      expect(rows[0].subtitle).to.equal('Updated subtitle')
      expect(rows[0].duration).to.equal(120)
      // Episode 2 dropped out of the feed but its cached row is kept
      expect(rows[1].title).to.equal('Episode 2')
    })

    it('skips feed items without an enclosure URL', async () => {
      await podcastManager.syncPodcastFeedEpisodes(getPodcastLibraryItem(), [
        createRssPodcastEpisode({ enclosure: null }),
        createRssPodcastEpisode({ enclosure: { type: 'audio/mpeg', length: '1' } }),
        createRssPodcastEpisode()
      ])

      const rows = await Database.podcastFeedEpisodeModel.findAll()
      expect(rows).to.have.lengthOf(1)
      expect(rows[0].enclosureURL).to.equal('https://example.com/episode1.mp3')
    })

    it('links cached rows to episodes downloaded before the cache existed', async () => {
      const podcastEpisode = await Database.podcastEpisodeModel.create({
        title: 'Episode 1',
        podcastId: podcast.id,
        enclosureURL: 'https://example.com/episode1.mp3',
        audioFile: { ino: '1', duration: 120, metadata: { filename: 'episode1.mp3', path: '/podcasts/a-podcast/episode1.mp3', size: 1024 } },
        chapters: [],
        extraData: {}
      })

      await podcastManager.syncPodcastFeedEpisodes({ media: { id: podcast.id, title: podcast.title, podcastEpisodes: [podcastEpisode] } }, [createRssPodcastEpisode()])

      const row = await Database.podcastFeedEpisodeModel.findOne({ where: { enclosureURL: 'https://example.com/episode1.mp3' } })
      expect(row.podcastEpisodeId).to.equal(podcastEpisode.id)
    })

    it('logs and swallows cache failures so a feed poll cannot fail', async () => {
      sinon.stub(Database.podcastFeedEpisodeModel, 'findOne').rejects(new Error('SQLITE_BUSY'))

      await podcastManager.syncPodcastFeedEpisodes(getPodcastLibraryItem(), [createRssPodcastEpisode()])

      expect(Logger.error.calledOnce).to.be.true
      expect(await Database.podcastFeedEpisodeModel.findAll()).to.have.lengthOf(0)
    })
  })

  describe('linkPodcastFeedEpisode', () => {
    it('sets podcastEpisodeId on the row with a matching enclosure URL', async () => {
      await podcastManager.syncPodcastFeedEpisodes(getPodcastLibraryItem(), [createRssPodcastEpisode()])

      await podcastManager.linkPodcastFeedEpisode(podcast.id, createRssPodcastEpisode(), 'episode-id-1')

      const row = await Database.podcastFeedEpisodeModel.findOne({ where: { enclosureURL: 'https://example.com/episode1.mp3' } })
      expect(row.podcastEpisodeId).to.equal('episode-id-1')
    })

    it('falls back to matching on guid when the enclosure URL changed', async () => {
      await podcastManager.syncPodcastFeedEpisodes(getPodcastLibraryItem(), [createRssPodcastEpisode()])

      await podcastManager.linkPodcastFeedEpisode(podcast.id, createRssPodcastEpisode({ enclosure: { url: 'https://example.com/moved.mp3' } }), 'episode-id-2')

      const row = await Database.podcastFeedEpisodeModel.findOne({ where: { guid: 'guid-1' } })
      expect(row.podcastEpisodeId).to.equal('episode-id-2')
    })

    it('does nothing when no cached row matches', async () => {
      await podcastManager.linkPodcastFeedEpisode(podcast.id, createRssPodcastEpisode(), 'episode-id-3')
      expect(await Database.podcastFeedEpisodeModel.findAll()).to.have.lengthOf(0)
    })
  })

  describe('unlinkPodcastFeedEpisode', () => {
    it('clears podcastEpisodeId but keeps the cached row', async () => {
      await podcastManager.syncPodcastFeedEpisodes(getPodcastLibraryItem(), [createRssPodcastEpisode()])
      await podcastManager.linkPodcastFeedEpisode(podcast.id, createRssPodcastEpisode(), 'episode-id-1')

      await podcastManager.unlinkPodcastFeedEpisode('episode-id-1')

      const rows = await Database.podcastFeedEpisodeModel.findAll()
      expect(rows).to.have.lengthOf(1)
      expect(rows[0].podcastEpisodeId).to.be.null
    })
  })

  describe('scanAddPodcastEpisodeAudioFile', () => {
    const audioFile = { ino: '1', duration: 120, metadata: { filename: 'episode1.mp3', path: '/podcasts/a-podcast/episode1.mp3', size: 1024 } }

    /**
     * @param {{ isAutoDownload: boolean, maxEpisodesToKeep?: number, podcastEpisodes?: object[] }} options
     */
    function stageCurrentDownload({ isAutoDownload, maxEpisodesToKeep = 0, podcastEpisodes = [] }) {
      const fakeLibraryItem = {
        id: libraryItem.id,
        libraryFiles: [],
        size: 0,
        changed: sinon.stub(),
        save: sinon.stub().resolves(),
        toOldJSONExpanded: sinon.stub().returns({ id: libraryItem.id }),
        media: {
          id: podcast.id,
          podcastEpisodes,
          maxEpisodesToKeep,
          numEpisodes: podcastEpisodes.length,
          save: sinon.stub().resolves()
        }
      }

      const fakePodcastEpisode = {
        id: 'new-episode-id',
        publishedAt: new Date(),
        toOldJSONExpanded: sinon.stub().returns({ id: 'new-episode-id' })
      }

      sinon.stub(LibraryFile.prototype, 'setDataFromPath').callsFake(function () {
        this.ino = '1'
        this.metadata = new FileMetadata({ filename: 'episode1.mp3', path: '/podcasts/a-podcast/episode1.mp3', relPath: 'episode1.mp3', ext: '.mp3', size: 1024 })
        this.addedAt = Date.now()
        this.updatedAt = Date.now()
        return Promise.resolve()
      })
      sinon.stub(podcastManager, 'probeAudioFile').resolves(audioFile)
      sinon.stub(Database.libraryItemModel, 'getExpandedById').resolves(fakeLibraryItem)
      sinon.stub(Database.podcastEpisodeModel, 'createFromRssPodcastEpisode').resolves(fakePodcastEpisode)
      sinon.stub(SocketAuthority, 'libraryItemEmitter')
      sinon.stub(SocketAuthority, 'emitter')
      sinon.stub(NotificationManager, 'onPodcastEpisodeDownloaded').resolves()

      podcastManager.currentDownload = {
        targetPath: '/podcasts/a-podcast/episode1.mp3',
        targetRelPath: 'episode1.mp3',
        libraryItem: { id: libraryItem.id, path: '/podcasts/a-podcast' },
        rssPodcastEpisode: createRssPodcastEpisode(),
        isAutoDownload
      }

      return { fakeLibraryItem, fakePodcastEpisode }
    }

    it('links the cached feed episode to the newly downloaded episode', async () => {
      await podcastManager.syncPodcastFeedEpisodes(getPodcastLibraryItem(), [createRssPodcastEpisode()])
      const { fakePodcastEpisode } = stageCurrentDownload({ isAutoDownload: false })

      const success = await podcastManager.scanAddPodcastEpisodeAudioFile()

      expect(success).to.be.true
      const row = await Database.podcastFeedEpisodeModel.findOne({ where: { enclosureURL: 'https://example.com/episode1.mp3' } })
      expect(row.podcastEpisodeId).to.equal(fakePodcastEpisode.id)
    })

    it('unlinks the cached row before destroying an episode pruned by the retention limit', async () => {
      const { fakeLibraryItem } = stageCurrentDownload({
        isAutoDownload: true,
        maxEpisodesToKeep: 1,
        podcastEpisodes: [{ id: 'old-episode-id', publishedAt: new Date(Date.UTC(2023, 0, 1)), audioFile: { ino: '1' } }]
      })

      await podcastManager.syncPodcastFeedEpisodes(getPodcastLibraryItem(), [
        createRssPodcastEpisode(),
        createRssPodcastEpisode({ title: 'Old episode', guid: 'guid-old', enclosure: { url: 'https://example.com/old.mp3', type: 'audio/mpeg', length: '1' } })
      ])
      await Database.podcastFeedEpisodeModel.update({ podcastEpisodeId: 'old-episode-id' }, { where: { enclosureURL: 'https://example.com/old.mp3' } })

      const oldEpisode = { id: 'old-episode-id', audioFile: { ino: '1' }, destroy: sinon.stub().resolves() }
      sinon.stub(podcastManager, 'getRemoveOldestEpisode').resolves(oldEpisode)
      sinon.stub(Database.playlistModel, 'removeMediaItemsFromPlaylists').resolves()
      sinon.stub(Database.mediaProgressModel, 'destroy').resolves()

      const success = await podcastManager.scanAddPodcastEpisodeAudioFile()

      expect(success).to.be.true
      expect(oldEpisode.destroy.calledOnce).to.be.true
      const oldRow = await Database.podcastFeedEpisodeModel.findOne({ where: { enclosureURL: 'https://example.com/old.mp3' } })
      expect(oldRow).to.not.be.null
      expect(oldRow.podcastEpisodeId).to.be.null
      expect(fakeLibraryItem.media.podcastEpisodes.map((episode) => episode.id)).to.not.include('old-episode-id')
    })
  })
})
