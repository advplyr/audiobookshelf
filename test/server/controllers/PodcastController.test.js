const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const PodcastController = require('../../../server/controllers/PodcastController')
const Logger = require('../../../server/Logger')
const SocketAuthority = require('../../../server/SocketAuthority')
const Scanner = require('../../../server/scanner/Scanner')
const fs = require('../../../server/libs/fsExtra')
const libraryItemsPodcastFilters = require('../../../server/utils/queries/libraryItemsPodcastFilters')
const zipHelpers = require('../../../server/utils/zipHelpers')

const { buildEpisodeUpdatePayload, validateEpisodeBatchEntries } = PodcastController

describe('PodcastController.buildEpisodeUpdatePayload', () => {
  beforeEach(() => {
    sinon.stub(Logger, 'debug')
  })

  afterEach(() => {
    sinon.restore()
  })

  it('returns an empty object for null, undefined, or non-object input', () => {
    expect(buildEpisodeUpdatePayload(null)).to.deep.equal({})
    expect(buildEpisodeUpdatePayload(undefined)).to.deep.equal({})
    expect(buildEpisodeUpdatePayload('invalid')).to.deep.equal({})
  })

  it('copies supported string fields and ignores unknown or non-string fields', () => {
    const result = buildEpisodeUpdatePayload({
      title: 'Episode 1',
      pubDate: 'Mon, 01 Jan 2024 00:00:00 GMT',
      episode: '1',
      season: '2',
      episodeType: 'full',
      // ignored
      id: 'override-id',
      podcastId: 'override-podcast',
      audioFile: { path: '/etc/passwd' },
      seasonNumber: 2,
      title2: 'ignored',
      episode2: 123
    })

    expect(result).to.deep.equal({
      title: 'Episode 1',
      pubDate: 'Mon, 01 Jan 2024 00:00:00 GMT',
      episode: '1',
      season: '2',
      episodeType: 'full'
    })
  })

  it('ignores non-string values for supported string fields', () => {
    expect(buildEpisodeUpdatePayload({ title: 123, season: null, description: {} })).to.deep.equal({})
  })

  it('sanitizes HTML in description and subtitle while keeping allowed tags and links', () => {
    const result = buildEpisodeUpdatePayload({
      description: '<p>Hello</p><script>alert(1)</script><img src="x" onerror="alert(1)"><a href="https://example.com">ok</a><a href="javascript:alert(1)">bad</a>',
      subtitle: '<b>Sub</b><script>xss()</script>'
    })

    expect(result.description).to.equal('<p>Hello</p><a href="https://example.com">ok</a><a>bad</a>')
    expect(result.subtitle).to.equal('<b>Sub</b>')
  })

  it('clears enclosure columns when enclosure is null', () => {
    expect(buildEpisodeUpdatePayload({ enclosure: null })).to.deep.equal({
      enclosureURL: null,
      enclosureSize: null,
      enclosureType: null
    })
  })

  it('maps valid enclosure fields and normalizes enclosureSize', () => {
    expect(
      buildEpisodeUpdatePayload({
        enclosure: { url: 'https://example.com/ep.mp3', type: 'audio/mpeg', length: '123456' }
      })
    ).to.deep.equal({
      enclosureURL: 'https://example.com/ep.mp3',
      enclosureType: 'audio/mpeg',
      enclosureSize: 123456
    })

    expect(
      buildEpisodeUpdatePayload({
        enclosure: { url: 'https://example.com/ep.mp3', length: 987.9 }
      })
    ).to.deep.equal({
      enclosureURL: 'https://example.com/ep.mp3',
      enclosureType: null,
      enclosureSize: 987
    })

    expect(
      buildEpisodeUpdatePayload({
        enclosure: { url: 'https://example.com/ep.mp3', length: -5 }
      })
    ).to.deep.equal({
      enclosureURL: 'https://example.com/ep.mp3',
      enclosureType: null,
      enclosureSize: null
    })

    expect(
      buildEpisodeUpdatePayload({
        enclosure: { url: 'https://example.com/ep.mp3', length: { bad: true } }
      })
    ).to.deep.equal({
      enclosureURL: 'https://example.com/ep.mp3',
      enclosureType: null,
      enclosureSize: null
    })

    expect(buildEpisodeUpdatePayload({ enclosure: { type: 'audio/mpeg' } })).to.deep.equal({})
  })

  it('accepts chapters starting at 0 and rejects invalid chapter arrays', () => {
    const validChapters = [
      { id: 0, start: 0, end: 60, title: 'Intro' },
      { id: 1, start: 60, end: 180, title: 'Main' }
    ]
    expect(buildEpisodeUpdatePayload({ chapters: validChapters })).to.deep.equal({ chapters: validChapters })

    expect(buildEpisodeUpdatePayload({ chapters: [null] })).to.deep.equal({})
    expect(buildEpisodeUpdatePayload({ chapters: [{ start: 0, title: '' }] })).to.deep.equal({})
    expect(buildEpisodeUpdatePayload({ chapters: [{ start: '0', title: 'Intro' }] })).to.deep.equal({})
    expect(buildEpisodeUpdatePayload({ chapters: [{ start: Number.NaN, title: 'Intro' }] })).to.deep.equal({})
  })

  it('accepts finite publishedAt timestamps and rejects NaN, Infinity, or non-numbers', () => {
    expect(buildEpisodeUpdatePayload({ publishedAt: 1700000000000 })).to.deep.equal({ publishedAt: 1700000000000 })
    expect(buildEpisodeUpdatePayload({ publishedAt: 0 })).to.deep.equal({ publishedAt: 0 })
    expect(buildEpisodeUpdatePayload({ publishedAt: Number.NaN })).to.deep.equal({})
    expect(buildEpisodeUpdatePayload({ publishedAt: Number.POSITIVE_INFINITY })).to.deep.equal({})
    expect(buildEpisodeUpdatePayload({ publishedAt: '1700000000000' })).to.deep.equal({})
  })
})

describe('PodcastController.validateEpisodeBatchEntries', () => {
  it('returns 400 when entries are missing, empty, malformed, or contain duplicate pairs', () => {
    for (const entries of [
      undefined,
      null,
      'invalid',
      [],
      [{ libraryItemId: 'li1' }, { episodeId: 'ep1' }],
      [{ libraryItemId: 123, episodeId: 'ep1' }],
      [{ libraryItemId: 'li1', episodeId: 'ep1' }, { libraryItemId: 'li1' }],
      [
        { libraryItemId: 'li1', episodeId: 'ep1' },
        { libraryItemId: 'li1', episodeId: 'ep1' }
      ]
    ]) {
      expect(validateEpisodeBatchEntries(entries)).to.deep.equal({ errorStatus: 400, errorMessage: 'Invalid payload' })
    }
  })

  it('requires a non-null payload object on every entry when requirePayload is true', () => {
    for (const entries of [
      [{ libraryItemId: 'li1', episodeId: 'ep1' }],
      [{ libraryItemId: 'li1', episodeId: 'ep1', payload: null }],
      [{ libraryItemId: 'li1', episodeId: 'ep1', payload: 'bad' }]
    ]) {
      expect(validateEpisodeBatchEntries(entries, { requirePayload: true })).to.deep.equal({
        errorStatus: 400,
        errorMessage: 'Invalid payload'
      })
    }

    expect(
      validateEpisodeBatchEntries([{ libraryItemId: 'li1', episodeId: 'ep1', payload: { title: 'A' } }], { requirePayload: true })
    ).to.deep.equal({ libraryItemIds: ['li1'], episodeIds: ['ep1'] })
  })

  it('returns deduplicated libraryItemIds and episodeIds for valid entries', () => {
    expect(
      validateEpisodeBatchEntries([
        { libraryItemId: 'li1', episodeId: 'ep1' },
        { libraryItemId: 'li1', episodeId: 'ep2' },
        { libraryItemId: 'li2', episodeId: 'ep3' }
      ])
    ).to.deep.equal({
      libraryItemIds: ['li1', 'li2'],
      episodeIds: ['ep1', 'ep2', 'ep3']
    })
  })
})

describe('PodcastController batch episode endpoints', () => {
  let library
  let libraryFolder
  let podcastItem1
  let podcastItem2
  let episode1
  let episode2
  let episode3
  let user

  function createFakeRes() {
    return {
      status: sinon.stub().returnsThis(),
      send: sinon.spy(),
      sendStatus: sinon.spy(),
      json: sinon.spy()
    }
  }

  function createAudioFile(filename, filePath, ino = '1') {
    return {
      ino,
      duration: 120,
      metadata: {
        filename,
        path: filePath,
        size: 1024
      }
    }
  }

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')

    library = await Database.libraryModel.create({ name: 'Podcasts', mediaType: 'podcast' })
    libraryFolder = await Database.libraryFolderModel.create({ path: '/podcasts', libraryId: library.id })

    const podcast1 = await Database.podcastModel.create({
      title: 'Podcast One',
      explicit: false,
      tags: ['tech'],
      genres: []
    })
    podcastItem1 = await Database.libraryItemModel.create({
      path: '/podcasts/podcast-one',
      libraryFiles: [{ ino: 'huge-blob-sentinel' }],
      mediaId: podcast1.id,
      mediaType: 'podcast',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })

    const podcast2 = await Database.podcastModel.create({
      title: '',
      explicit: true,
      tags: ['restricted'],
      genres: []
    })
    podcastItem2 = await Database.libraryItemModel.create({
      path: '/podcasts/podcast-two',
      libraryFiles: [],
      mediaId: podcast2.id,
      mediaType: 'podcast',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })

    episode1 = await Database.podcastEpisodeModel.create({
      title: 'Ep 1',
      podcastId: podcast1.id,
      audioFile: createAudioFile('ep1.mp3', '/podcasts/podcast-one/ep1.mp3', '101'),
      chapters: [],
      extraData: {}
    })
    episode2 = await Database.podcastEpisodeModel.create({
      title: 'Ep 2',
      podcastId: podcast1.id,
      audioFile: createAudioFile('ep2.mp3', '/podcasts/podcast-one/ep2.mp3', '102'),
      chapters: [],
      extraData: {}
    })
    episode3 = await Database.podcastEpisodeModel.create({
      title: 'Ep 3',
      podcastId: podcast2.id,
      audioFile: createAudioFile('ep1.mp3', '/podcasts/podcast-two/ep1.mp3', '103'),
      chapters: [],
      extraData: {}
    })

    user = await Database.userModel.create({
      username: 'tester',
      type: 'user',
      isActive: true,
      permissions: {
        download: true,
        update: true,
        delete: false,
        upload: false,
        accessAllLibraries: true,
        accessAllTags: true,
        accessExplicitContent: true
      }
    })
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  it('returns 400 without querying DB when any batch episode endpoint receives an invalid payload', async () => {
    user.permissions = { ...user.permissions, delete: true }
    const findAllSpy = sinon.spy(Database.libraryItemModel, 'findAll')
    const findExpandedSpy = sinon.spy(Database.libraryItemModel, 'findAllExpandedWhere')

    for (const invoke of [
      (res) => PodcastController.batchGetEpisodes({ user, body: { episodes: [] } }, res),
      (res) => PodcastController.batchUpdateEpisodes({ user, body: [{ libraryItemId: podcastItem1.id, episodeId: episode1.id }] }, res),
      (res) => PodcastController.batchDeleteEpisodes({ user, query: {}, body: { episodes: [] } }, res),
      (res) => PodcastController.batchDownloadEpisodes({ user, body: { episodes: [] } }, res)
    ]) {
      const res = createFakeRes()
      await invoke(res)
      expect(res.status.calledOnceWith(400)).to.be.true
      expect(res.send.calledOnceWith('Invalid payload')).to.be.true
    }

    expect(findAllSpy.called).to.be.false
    expect(findExpandedSpy.called).to.be.false
  })

  describe('batchGetEpisodes', () => {
    it('preserves request order, omits missing/non-podcast entries, and returns expanded episodes', async () => {
      const book = await Database.bookModel.create({ title: 'A Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
      const bookItem = await Database.libraryItemModel.create({
        libraryFiles: [],
        mediaId: book.id,
        mediaType: 'book',
        libraryId: library.id,
        libraryFolderId: libraryFolder.id
      })

      const res = createFakeRes()
      await PodcastController.batchGetEpisodes(
        {
          user,
          body: {
            episodes: [
              { libraryItemId: podcastItem2.id, episodeId: episode3.id },
              { libraryItemId: podcastItem1.id, episodeId: episode2.id },
              { libraryItemId: podcastItem1.id, episodeId: 'missing-episode' },
              { libraryItemId: bookItem.id, episodeId: episode1.id },
              { libraryItemId: podcastItem1.id, episodeId: episode1.id }
            ]
          }
        },
        res
      )

      expect(res.json.calledOnce).to.be.true
      const { episodes } = res.json.firstCall.args[0]
      expect(episodes.map((e) => `${e.libraryItemId}:${e.id}`)).to.deep.equal([`${podcastItem2.id}:${episode3.id}`, `${podcastItem1.id}:${episode2.id}`, `${podcastItem1.id}:${episode1.id}`])
      expect(episodes[1].audioTrack.contentUrl).to.equal(`/api/items/${podcastItem1.id}/file/102`)
      expect(episodes[1].duration).to.equal(120)
    })

    it('omits cross-podcast mismatched (libraryItemId, episodeId) pairs', async () => {
      const res = createFakeRes()
      await PodcastController.batchGetEpisodes(
        {
          user,
          body: {
            episodes: [
              { libraryItemId: podcastItem1.id, episodeId: episode3.id },
              { libraryItemId: podcastItem2.id, episodeId: episode1.id }
            ]
          }
        },
        res
      )

      expect(res.json.calledOnce).to.be.true
      expect(res.json.firstCall.args[0]).to.deep.equal({ episodes: [] })
    })

    it('returns 403 when user lacks access to a referenced podcast', async () => {
      user.permissions = {
        ...user.permissions,
        accessExplicitContent: false
      }

      const res = createFakeRes()
      await PodcastController.batchGetEpisodes(
        {
          user,
          body: {
            episodes: [
              { libraryItemId: podcastItem1.id, episodeId: episode1.id },
              { libraryItemId: podcastItem2.id, episodeId: episode3.id }
            ]
          }
        },
        res
      )

      expect(res.sendStatus.calledOnceWith(403)).to.be.true
      expect(res.json.called).to.be.false
    })

    it('excludes orphaned podcast library items with missing media without crashing access checks', async () => {
      const orphanedItem = await Database.libraryItemModel.create({
        libraryFiles: [],
        mediaId: '00000000-0000-4000-8000-000000000999',
        mediaType: 'podcast',
        libraryId: library.id,
        libraryFolderId: libraryFolder.id
      })

      const res = createFakeRes()
      await PodcastController.batchGetEpisodes(
        {
          user,
          body: {
            episodes: [
              { libraryItemId: orphanedItem.id, episodeId: episode1.id },
              { libraryItemId: podcastItem1.id, episodeId: episode1.id }
            ]
          }
        },
        res
      )

      expect(res.json.calledOnce).to.be.true
      expect(res.json.firstCall.args[0].episodes).to.have.lengthOf(1)
      expect(res.json.firstCall.args[0].episodes[0].id).to.equal(episode1.id)
    })

    it('projects only required libraryItem and podcast attributes and uses required inner join', async () => {
      const findSpy = sinon.spy(Database.libraryItemModel, 'findAll')

      const res = createFakeRes()
      await PodcastController.batchGetEpisodes(
        {
          user,
          body: {
            episodes: [{ libraryItemId: podcastItem1.id, episodeId: episode1.id }]
          }
        },
        res
      )

      expect(findSpy.calledOnce).to.be.true
      const queryOptions = findSpy.firstCall.args[0]
      expect(queryOptions.attributes).to.deep.equal(['id', 'libraryId', 'mediaId', 'mediaType', 'path'])
      expect(queryOptions.attributes).to.not.include('libraryFiles')
      expect(queryOptions.include[0].required).to.be.true
      expect(queryOptions.include[0].attributes).to.deep.equal(['id', 'explicit', 'tags'])
    })

    it('returns 500 when a database query throws unexpectedly', async () => {
      sinon.stub(Database.libraryItemModel, 'findAll').rejects(new Error('SQLITE_BUSY'))

      const res = createFakeRes()
      await PodcastController.batchGetEpisodes(
        {
          user,
          body: {
            episodes: [{ libraryItemId: podcastItem1.id, episodeId: episode1.id }]
          }
        },
        res
      )

      expect(res.status.calledOnceWith(500)).to.be.true
      expect(res.send.calledOnceWith('Failed to get episodes')).to.be.true
      expect(Logger.error.calledOnce).to.be.true
    })
  })

  describe('batchUpdateEpisodes', () => {
    it('returns 403 when user lacks canUpdate permission without querying DB', async () => {
      user.permissions = { ...user.permissions, update: false }
      const findSpy = sinon.spy(Database.libraryItemModel, 'findAllExpandedWhere')
      const res = createFakeRes()

      await PodcastController.batchUpdateEpisodes(
        {
          user,
          body: [{ libraryItemId: podcastItem1.id, episodeId: episode1.id, payload: { title: 'Updated' } }]
        },
        res
      )

      expect(res.sendStatus.calledOnceWith(403)).to.be.true
      expect(findSpy.called).to.be.false
    })

    it('returns 403 when user lacks access to a referenced podcast', async () => {
      user.permissions = { ...user.permissions, accessExplicitContent: false }
      const emitStub = sinon.stub(SocketAuthority, 'podcastEpisodesUpdatedEmitter')
      const itemEmitStub = sinon.stub(SocketAuthority, 'libraryItemEmitter')
      const res = createFakeRes()

      await PodcastController.batchUpdateEpisodes(
        {
          user,
          body: [
            { libraryItemId: podcastItem1.id, episodeId: episode1.id, payload: { title: 'Should Not Save' } },
            { libraryItemId: podcastItem2.id, episodeId: episode3.id, payload: { title: 'Restricted' } }
          ]
        },
        res
      )

      expect(res.sendStatus.calledOnceWith(403)).to.be.true
      expect(emitStub.called).to.be.false
      expect(itemEmitStub.called).to.be.false
      await episode1.reload()
      expect(episode1.title).to.equal('Ep 1')
    })

    it('returns 404 when no requested episodes exist or only non-podcast items match', async () => {
      const book = await Database.bookModel.create({ title: 'A Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
      const bookItem = await Database.libraryItemModel.create({
        libraryFiles: [],
        mediaId: book.id,
        mediaType: 'book',
        libraryId: library.id,
        libraryFolderId: libraryFolder.id
      })

      const res = createFakeRes()
      await PodcastController.batchUpdateEpisodes(
        {
          user,
          body: [
            { libraryItemId: podcastItem1.id, episodeId: 'missing-ep', payload: { title: 'Nope' } },
            { libraryItemId: bookItem.id, episodeId: episode1.id, payload: { title: 'Nope' } }
          ]
        },
        res
      )

      expect(res.status.calledOnceWith(404)).to.be.true
      expect(res.send.calledOnceWith('Episodes not found')).to.be.true
    })

    it('updates episodes across podcasts in a transaction, omits missing entries, and emits once per modified podcast', async () => {
      const emitStub = sinon.stub(SocketAuthority, 'podcastEpisodesUpdatedEmitter')
      const itemEmitStub = sinon.stub(SocketAuthority, 'libraryItemEmitter')
      const res = createFakeRes()

      await PodcastController.batchUpdateEpisodes(
        {
          user,
          body: [
            { libraryItemId: podcastItem1.id, episodeId: episode1.id, payload: { title: 'Ep 1 Updated', season: '2' } },
            { libraryItemId: podcastItem1.id, episodeId: episode2.id, payload: { title: 'Ep 2' } },
            { libraryItemId: podcastItem1.id, episodeId: 'missing-ep', payload: { title: 'Ignored' } },
            { libraryItemId: podcastItem2.id, episodeId: episode3.id, payload: { title: 'Ep 3 Updated', description: '<p>Clean</p><script>bad()</script>' } }
          ]
        },
        res
      )

      expect(res.json.calledOnceWith({ success: true, updates: 2 })).to.be.true

      await episode1.reload()
      await episode2.reload()
      await episode3.reload()
      expect(episode1.title).to.equal('Ep 1 Updated')
      expect(episode1.season).to.equal('2')
      expect(episode2.title).to.equal('Ep 2')
      expect(episode3.title).to.equal('Ep 3 Updated')
      expect(episode3.description).to.equal('<p>Clean</p>')

      expect(emitStub.callCount).to.equal(2)
      expect(emitStub.getCalls().map((c) => [c.args[0].id, c.args[1].map((ep) => ep.id)])).to.deep.equal([
        [podcastItem1.id, [episode1.id]],
        [podcastItem2.id, [episode3.id]]
      ])
      expect(itemEmitStub.getCalls().map((c) => [c.args[0], c.args[1].id, c.args[2]])).to.deep.equal([
        ['item_updated', podcastItem1.id, { v3: 'none' }],
        ['item_updated', podcastItem2.id, { v3: 'none' }]
      ])
    })

    it('returns updates: 0 and emits no socket events when payloads produce no changes', async () => {
      const emitStub = sinon.stub(SocketAuthority, 'podcastEpisodesUpdatedEmitter')
      const itemEmitStub = sinon.stub(SocketAuthority, 'libraryItemEmitter')
      const res = createFakeRes()

      await PodcastController.batchUpdateEpisodes(
        {
          user,
          body: [{ libraryItemId: podcastItem1.id, episodeId: episode1.id, payload: { title: 'Ep 1', unknownField: 'ignored' } }]
        },
        res
      )

      expect(res.json.calledOnceWith({ success: true, updates: 0 })).to.be.true
      expect(emitStub.called).to.be.false
      expect(itemEmitStub.called).to.be.false
    })

    it('rolls back transaction and returns 500 when saving an episode fails mid-batch', async () => {
      const emitStub = sinon.stub(SocketAuthority, 'podcastEpisodesUpdatedEmitter')
      const itemEmitStub = sinon.stub(SocketAuthority, 'libraryItemEmitter')
      const originalSave = Database.podcastEpisodeModel.prototype.save
      let saveCalls = 0
      sinon.stub(Database.podcastEpisodeModel.prototype, 'save').callsFake(function (...args) {
        saveCalls++
        if (saveCalls === 2) return Promise.reject(new Error('SQLITE_BUSY'))
        return originalSave.apply(this, args)
      })

      const res = createFakeRes()
      await PodcastController.batchUpdateEpisodes(
        {
          user,
          body: [
            { libraryItemId: podcastItem1.id, episodeId: episode1.id, payload: { title: 'Rolled Back' } },
            { libraryItemId: podcastItem1.id, episodeId: episode2.id, payload: { title: 'Fails Save' } }
          ]
        },
        res
      )

      expect(res.status.calledOnceWith(500)).to.be.true
      expect(res.send.calledOnceWith('Failed to update episodes')).to.be.true
      expect(emitStub.called).to.be.false
      expect(itemEmitStub.called).to.be.false

      await episode1.reload()
      expect(episode1.title).to.equal('Ep 1')
    })
  })

  describe('batchDeleteEpisodes', () => {
    it('returns 403 when user lacks canDelete permission without querying DB', async () => {
      const findSpy = sinon.spy(Database.libraryItemModel, 'findAllExpandedWhere')
      const res = createFakeRes()

      await PodcastController.batchDeleteEpisodes(
        {
          user,
          query: {},
          body: { episodes: [{ libraryItemId: podcastItem1.id, episodeId: episode1.id }] }
        },
        res
      )

      expect(res.sendStatus.calledOnceWith(403)).to.be.true
      expect(findSpy.called).to.be.false
    })

    it('returns 403 when user lacks access to a referenced podcast', async () => {
      user.permissions = { ...user.permissions, delete: true, accessExplicitContent: false }
      const res = createFakeRes()

      await PodcastController.batchDeleteEpisodes(
        {
          user,
          query: {},
          body: {
            episodes: [
              { libraryItemId: podcastItem1.id, episodeId: episode1.id },
              { libraryItemId: podcastItem2.id, episodeId: episode3.id }
            ]
          }
        },
        res
      )

      expect(res.sendStatus.calledOnceWith(403)).to.be.true
      expect(await Database.podcastEpisodeModel.findByPk(episode1.id)).to.not.be.null
    })

    it('returns 404 when no requested episodes are found', async () => {
      user.permissions = { ...user.permissions, delete: true }
      const res = createFakeRes()

      await PodcastController.batchDeleteEpisodes(
        {
          user,
          query: {},
          body: { episodes: [{ libraryItemId: podcastItem1.id, episodeId: 'missing-ep' }] }
        },
        res
      )

      expect(res.status.calledOnceWith(404)).to.be.true
      expect(res.send.calledOnceWith('Episodes not found')).to.be.true
    })

    it('soft-deletes episodes across podcasts, cleans up progress/playlists/libraryFiles/numEpisodes, and emits once per podcast', async () => {
      user.permissions = { ...user.permissions, delete: true }

      podcastItem1.libraryFiles = [{ ino: '101' }, { ino: '102' }, { ino: 'keep-1' }]
      podcastItem1.changed('libraryFiles', true)
      await podcastItem1.save()

      podcastItem2.libraryFiles = [{ ino: '103' }]
      podcastItem2.changed('libraryFiles', true)
      await podcastItem2.save()

      await Database.mediaProgressModel.create({
        userId: user.id,
        mediaItemId: episode1.id,
        mediaItemType: 'podcastEpisode',
        duration: 120,
        currentTime: 30,
        isFinished: false
      })
      await Database.mediaProgressModel.create({
        userId: user.id,
        mediaItemId: episode2.id,
        mediaItemType: 'podcastEpisode',
        duration: 120,
        currentTime: 60,
        isFinished: false
      })

      const playlistStub = sinon.stub(Database.playlistModel, 'removeMediaItemsFromPlaylists').resolves()
      const cacheStub = sinon.stub(libraryItemsPodcastFilters, 'clearCountCache')
      const fsRemoveStub = sinon.stub(fs, 'remove').resolves()
      const emitStub = sinon.stub(SocketAuthority, 'libraryItemEmitter')
      const removedEmitStub = sinon.stub(SocketAuthority, 'podcastEpisodesRemovedEmitter')

      const res = createFakeRes()
      await PodcastController.batchDeleteEpisodes(
        {
          user,
          query: {},
          body: {
            episodes: [
              { libraryItemId: podcastItem1.id, episodeId: episode1.id },
              { libraryItemId: podcastItem1.id, episodeId: 'missing-ep' },
              { libraryItemId: podcastItem2.id, episodeId: episode3.id }
            ]
          }
        },
        res
      )

      expect(res.json.calledOnceWith({ success: true, removed: 2 })).to.be.true
      expect(fsRemoveStub.called).to.be.false
      expect(playlistStub.calledOnceWith([episode1.id, episode3.id])).to.be.true
      expect(cacheStub.calledOnceWith('podcastEpisode', 'afterDestroy')).to.be.true

      expect(await Database.podcastEpisodeModel.findByPk(episode1.id)).to.be.null
      expect(await Database.podcastEpisodeModel.findByPk(episode3.id)).to.be.null
      expect(await Database.podcastEpisodeModel.findByPk(episode2.id)).to.not.be.null

      expect(await Database.mediaProgressModel.count({ where: { mediaItemId: episode1.id } })).to.equal(0)
      expect(await Database.mediaProgressModel.count({ where: { mediaItemId: episode2.id } })).to.equal(1)

      await podcastItem1.reload()
      await podcastItem2.reload()
      const podcast1 = await Database.podcastModel.findByPk(podcastItem1.mediaId)
      const podcast2 = await Database.podcastModel.findByPk(podcastItem2.mediaId)
      expect(podcastItem1.libraryFiles.map((f) => f.ino)).to.deep.equal(['102', 'keep-1'])
      expect(podcast1.numEpisodes).to.equal(1)
      expect(podcastItem2.libraryFiles).to.deep.equal([])
      expect(podcast2.numEpisodes).to.equal(0)

      expect(emitStub.callCount).to.equal(2)
      expect(emitStub.getCalls().map((c) => [c.args[0], c.args[1].id, c.args[2]])).to.deep.equal([
        ['item_updated', podcastItem1.id, { v3: 'minified' }],
        ['item_updated', podcastItem2.id, { v3: 'minified' }]
      ])
      expect(removedEmitStub.getCalls().map((c) => [c.args[0].id, c.args[1].map((ep) => ep.id)])).to.deep.equal([
        [podcastItem1.id, [episode1.id]],
        [podcastItem2.id, [episode3.id]]
      ])
    })

    it('hard-deletes audio files when hard=1 and continues if one unlink fails', async () => {
      user.permissions = { ...user.permissions, delete: true }
      sinon.stub(Database.playlistModel, 'removeMediaItemsFromPlaylists').resolves()
      sinon.stub(libraryItemsPodcastFilters, 'clearCountCache')
      sinon.stub(SocketAuthority, 'libraryItemEmitter')

      const fsRemoveStub = sinon.stub(fs, 'remove')
      fsRemoveStub.onFirstCall().rejects(new Error('ENOENT'))
      fsRemoveStub.onSecondCall().resolves()

      const res = createFakeRes()
      await PodcastController.batchDeleteEpisodes(
        {
          user,
          query: { hard: '1' },
          body: {
            episodes: [
              { libraryItemId: podcastItem1.id, episodeId: episode1.id },
              { libraryItemId: podcastItem2.id, episodeId: episode3.id }
            ]
          }
        },
        res
      )

      expect(res.json.calledOnceWith({ success: true, removed: 2 })).to.be.true
      expect(fsRemoveStub.callCount).to.equal(2)
      expect(fsRemoveStub.firstCall.args[0]).to.equal('/podcasts/podcast-one/ep1.mp3')
      expect(fsRemoveStub.secondCall.args[0]).to.equal('/podcasts/podcast-two/ep1.mp3')
      expect(Logger.error.calledOnce).to.be.true
      expect(await Database.podcastEpisodeModel.findByPk(episode1.id)).to.be.null
      expect(await Database.podcastEpisodeModel.findByPk(episode3.id)).to.be.null
    })

    it('returns 500 and does not unlink files when database deletion fails unexpectedly', async () => {
      user.permissions = { ...user.permissions, delete: true }
      sinon.stub(Database.playlistModel, 'removeMediaItemsFromPlaylists').resolves()
      const fsRemoveStub = sinon.stub(fs, 'remove').resolves()
      const emitStub = sinon.stub(SocketAuthority, 'libraryItemEmitter')
      sinon.stub(Database.podcastEpisodeModel, 'destroy').rejects(new Error('SQLITE_BUSY'))

      const res = createFakeRes()
      await PodcastController.batchDeleteEpisodes(
        {
          user,
          query: { hard: '1' },
          body: { episodes: [{ libraryItemId: podcastItem1.id, episodeId: episode1.id }] }
        },
        res
      )

      expect(res.status.calledOnceWith(500)).to.be.true
      expect(res.send.calledOnceWith('Failed to delete episodes')).to.be.true
      expect(fsRemoveStub.called).to.be.false
      expect(emitStub.called).to.be.false
    })
  })

  describe('removeEpisode', () => {
    it('removes the episode and its library file, and emits a v3-minified item_updated plus episodes_removed', async () => {
      podcastItem1.libraryFiles = [{ ino: '101' }, { ino: '102' }]
      podcastItem1.changed('libraryFiles', true)
      await podcastItem1.save()
      const libraryItem = await Database.libraryItemModel.getExpandedById(podcastItem1.id)

      sinon.stub(Database.playlistModel, 'removeMediaItemsFromPlaylists').resolves()
      const emitStub = sinon.stub(SocketAuthority, 'libraryItemEmitter')
      const removedEmitStub = sinon.stub(SocketAuthority, 'podcastEpisodesRemovedEmitter')

      const res = createFakeRes()
      await PodcastController.removeEpisode({ user, query: {}, params: { episodeId: episode1.id }, libraryItem }, res)

      expect(res.json.calledOnce).to.be.true
      expect(await Database.podcastEpisodeModel.findByPk(episode1.id)).to.be.null
      expect(libraryItem.libraryFiles.map((f) => f.ino)).to.deep.equal(['102'])

      expect(emitStub.calledOnceWith('item_updated', libraryItem, { v3: 'minified' })).to.be.true
      expect(removedEmitStub.calledOnce).to.be.true
      expect(removedEmitStub.firstCall.args[0]).to.equal(libraryItem)
      expect(removedEmitStub.firstCall.args[1].map((ep) => ep.id)).to.deep.equal([episode1.id])
    })
  })

  describe('updateEpisode', () => {
    it('saves the episode and emits episodes updated for it', async () => {
      const libraryItem = await Database.libraryItemModel.getExpandedById(podcastItem1.id)
      const emitStub = sinon.stub(SocketAuthority, 'podcastEpisodesUpdatedEmitter')
      const itemEmitStub = sinon.stub(SocketAuthority, 'libraryItemEmitter')

      const res = createFakeRes()
      await PodcastController.updateEpisode({ user, params: { episodeId: episode1.id }, body: { title: 'Ep 1 Renamed' }, libraryItem }, res)

      expect(res.json.calledOnce).to.be.true
      await episode1.reload()
      expect(episode1.title).to.equal('Ep 1 Renamed')
      expect(emitStub.calledOnce).to.be.true
      expect(emitStub.firstCall.args[0]).to.equal(libraryItem)
      expect(emitStub.firstCall.args[1].map((ep) => ep.id)).to.deep.equal([episode1.id])
      expect(itemEmitStub.calledOnceWith('item_updated', libraryItem, { v3: 'none' })).to.be.true
    })

    it('emits nothing when the payload produces no changes', async () => {
      const libraryItem = await Database.libraryItemModel.getExpandedById(podcastItem1.id)
      const emitStub = sinon.stub(SocketAuthority, 'podcastEpisodesUpdatedEmitter')
      const itemEmitStub = sinon.stub(SocketAuthority, 'libraryItemEmitter')

      const res = createFakeRes()
      await PodcastController.updateEpisode({ user, params: { episodeId: episode1.id }, body: { title: 'Ep 1' }, libraryItem }, res)

      expect(res.json.calledOnce).to.be.true
      expect(emitStub.called).to.be.false
      expect(itemEmitStub.called).to.be.false
    })
  })

  describe('quickMatchEpisodes', () => {
    it('emits episodes updated with the matched episodes and responds with their count', async () => {
      const libraryItem = { id: podcastItem1.id }
      const updatedEpisodes = [{ id: episode1.id }, { id: episode2.id }]
      const matchStub = sinon.stub(Scanner, 'quickMatchPodcastEpisodes').resolves(updatedEpisodes)
      const emitStub = sinon.stub(SocketAuthority, 'podcastEpisodesUpdatedEmitter')
      const itemEmitStub = sinon.stub(SocketAuthority, 'libraryItemEmitter')

      const res = createFakeRes()
      await PodcastController.quickMatchEpisodes({ user: { isAdminOrUp: true }, query: { override: '1' }, libraryItem }, res)

      expect(matchStub.calledOnceWith(libraryItem, { overrideDetails: true })).to.be.true
      expect(emitStub.calledOnceWith(libraryItem, updatedEpisodes)).to.be.true
      expect(itemEmitStub.calledOnceWith('item_updated', libraryItem, { v3: 'none' })).to.be.true
      expect(res.json.calledOnceWith({ numEpisodesUpdated: 2 })).to.be.true
    })

    it('emits nothing when no episodes were matched', async () => {
      sinon.stub(Scanner, 'quickMatchPodcastEpisodes').resolves([])
      const emitStub = sinon.stub(SocketAuthority, 'podcastEpisodesUpdatedEmitter')
      const itemEmitStub = sinon.stub(SocketAuthority, 'libraryItemEmitter')

      const res = createFakeRes()
      await PodcastController.quickMatchEpisodes({ user: { isAdminOrUp: true }, query: {}, libraryItem: { id: podcastItem1.id } }, res)

      expect(emitStub.called).to.be.false
      expect(itemEmitStub.called).to.be.false
      expect(res.json.calledOnceWith({ numEpisodesUpdated: 0 })).to.be.true
    })
  })

  describe('batchDownloadEpisodes', () => {
    it('returns 403 when user lacks canDownload permission without querying DB', async () => {
      user.permissions = { ...user.permissions, download: false }
      const findSpy = sinon.spy(Database.libraryItemModel, 'findAll')
      const res = createFakeRes()

      await PodcastController.batchDownloadEpisodes(
        {
          user,
          body: { episodes: [{ libraryItemId: podcastItem1.id, episodeId: episode1.id }] }
        },
        res
      )

      expect(res.sendStatus.calledOnceWith(403)).to.be.true
      expect(findSpy.called).to.be.false
    })

    it('returns 403 when user lacks access to a referenced podcast', async () => {
      user.permissions = { ...user.permissions, accessExplicitContent: false }
      const zipStub = sinon.stub(zipHelpers, 'zipDirectoriesPipe').resolves()
      const res = createFakeRes()

      await PodcastController.batchDownloadEpisodes(
        {
          user,
          body: {
            episodes: [
              { libraryItemId: podcastItem1.id, episodeId: episode1.id },
              { libraryItemId: podcastItem2.id, episodeId: episode3.id }
            ]
          }
        },
        res
      )

      expect(res.sendStatus.calledOnceWith(403)).to.be.true
      expect(zipStub.called).to.be.false
    })

    it('groups multi-podcast episodes into podcast folders', async () => {
      const zipStub = sinon.stub(zipHelpers, 'zipDirectoriesPipe').resolves()
      const res = createFakeRes()

      await PodcastController.batchDownloadEpisodes(
        {
          user,
          body: {
            episodes: [
              { libraryItemId: podcastItem1.id, episodeId: episode1.id },
              { libraryItemId: podcastItem2.id, episodeId: episode3.id }
            ]
          }
        },
        res
      )

      expect(zipStub.calledOnce).to.be.true
      const [fileEntries] = zipStub.firstCall.args
      expect(fileEntries).to.deep.equal([
        { path: '/podcasts/podcast-one/ep1.mp3', isFile: true, name: 'podcast-one/ep1.mp3' },
        { path: '/podcasts/podcast-two/ep1.mp3', isFile: true, name: 'podcast-two/ep1.mp3' }
      ])
    })

    it('uses flat filenames for single-podcast downloads and disambiguates duplicate names', async () => {
      episode2.audioFile = createAudioFile('ep1.mp3', '/podcasts/podcast-one/sub/ep1.mp3', '102')
      episode2.changed('audioFile', true)
      await episode2.save()

      const zipStub = sinon.stub(zipHelpers, 'zipDirectoriesPipe').resolves()
      const res = createFakeRes()

      await PodcastController.batchDownloadEpisodes(
        {
          user,
          body: {
            episodes: [
              { libraryItemId: podcastItem1.id, episodeId: episode1.id },
              { libraryItemId: podcastItem1.id, episodeId: episode2.id }
            ]
          }
        },
        res
      )

      expect(zipStub.calledOnce).to.be.true
      const [fileEntries] = zipStub.firstCall.args
      expect(fileEntries).to.deep.equal([
        { path: '/podcasts/podcast-one/ep1.mp3', isFile: true, name: 'ep1.mp3' },
        { path: '/podcasts/podcast-one/sub/ep1.mp3', isFile: true, name: 'ep1 (2).mp3' }
      ])
    })

    it('returns 404 when no downloadable episode files are found', async () => {
      episode1.audioFile = { ino: '101', duration: 120, metadata: {} }
      episode1.changed('audioFile', true)
      await episode1.save()

      const zipStub = sinon.stub(zipHelpers, 'zipDirectoriesPipe').resolves()
      const res = createFakeRes()

      await PodcastController.batchDownloadEpisodes(
        {
          user,
          body: {
            episodes: [
              { libraryItemId: podcastItem1.id, episodeId: episode1.id },
              { libraryItemId: podcastItem1.id, episodeId: 'missing-ep' }
            ]
          }
        },
        res
      )

      expect(res.status.calledOnceWith(404)).to.be.true
      expect(res.send.calledOnceWith('No downloadable episode files found')).to.be.true
      expect(zipStub.called).to.be.false
    })

    it('delegates zip streaming errors to zipHelpers.handleDownloadError', async () => {
      const zipError = new Error('ENOENT')
      sinon.stub(zipHelpers, 'zipDirectoriesPipe').rejects(zipError)
      const handleErrorStub = sinon.stub(zipHelpers, 'handleDownloadError')
      const res = createFakeRes()

      await PodcastController.batchDownloadEpisodes(
        {
          user,
          body: { episodes: [{ libraryItemId: podcastItem1.id, episodeId: episode1.id }] }
        },
        res
      )

      expect(handleErrorStub.calledOnceWith(zipError, res)).to.be.true
      expect(Logger.error.calledOnce).to.be.true
    })

    it('returns 500 when episode resolution fails unexpectedly', async () => {
      sinon.stub(Database.libraryItemModel, 'findAll').rejects(new Error('SQLITE_BUSY'))
      const res = createFakeRes()

      await PodcastController.batchDownloadEpisodes(
        {
          user,
          body: {
            episodes: [{ libraryItemId: podcastItem1.id, episodeId: episode1.id }]
          }
        },
        res
      )

      expect(res.status.calledOnceWith(500)).to.be.true
      expect(res.send.calledOnceWith('Download failed')).to.be.true
      expect(Logger.error.calledOnce).to.be.true
    })
  })
})
