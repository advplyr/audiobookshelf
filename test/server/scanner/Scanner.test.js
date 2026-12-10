const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const Scanner = require('../../../server/scanner/Scanner')
const SocketAuthority = require('../../../server/SocketAuthority')
const BookFinder = require('../../../server/finders/BookFinder')
const PodcastFinder = require('../../../server/finders/PodcastFinder')

describe('Scanner.quickMatchBookBuildUpdatePayload', () => {
  /** @type {import('../../../server/models/Library')} */
  let library
  /** @type {import('../../../server/models/LibraryItem')} */
  let libraryItem
  /** @type {import('../../../server/models/Book')} */
  let book

  const apiRouterCtx = {
    checkRemoveAuthorsWithNoBooks: sinon.stub().resolves(),
    checkRemoveEmptySeries: sinon.stub().resolves()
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

    library = await Database.libraryModel.create({ name: 'Test Library', mediaType: 'book' })
    const libraryFolder = await Database.libraryFolderModel.create({ path: '/test', libraryId: library.id })
    book = await Database.bookModel.create({ title: 'Test Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    libraryItem = await Database.libraryItemModel.create({
      libraryFiles: [],
      mediaId: book.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })
    libraryItem.media = book
    // Stale in-memory associations: DB may already have links from a concurrent quick match
    book.authors = []
    book.series = []
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  it('does not throw when bookSeries link already exists from a concurrent quick match', async () => {
    const series = await Database.seriesModel.create({ name: 'Crescent City', libraryId: library.id })
    await Database.bookSeriesModel.create({ bookId: book.id, seriesId: series.id, sequence: '3' })

    const result = await Scanner.quickMatchBookBuildUpdatePayload(
      apiRouterCtx,
      libraryItem,
      {
        series: [{ series: 'Crescent City', sequence: '3' }]
      },
      {}
    )

    expect(result.hasSeriesUpdates).to.be.true
    expect(libraryItem.media.series).to.have.lengthOf(1)
    expect(libraryItem.media.series[0].id).to.equal(series.id)
    expect(libraryItem.media.series[0].bookSeries).to.exist
    expect(libraryItem.media.series[0].bookSeries.sequence).to.equal('3')

    const links = await Database.bookSeriesModel.findAll({ where: { bookId: book.id, seriesId: series.id } })
    expect(links).to.have.lengthOf(1)
  })

  it('reuses an existing series when create hits the name unique constraint', async () => {
    const series = await Database.seriesModel.create({ name: 'Crescent City', libraryId: library.id })
    sinon.stub(Database.seriesModel, 'getByNameAndLibrary').resolves(null)

    const result = await Scanner.quickMatchBookBuildUpdatePayload(
      apiRouterCtx,
      libraryItem,
      {
        series: [{ series: 'Crescent City', sequence: '3' }]
      },
      {}
    )

    expect(result.hasSeriesUpdates).to.be.true
    expect(libraryItem.media.series).to.have.lengthOf(1)
    expect(libraryItem.media.series[0].id).to.equal(series.id)

    const seriesRows = await Database.seriesModel.findAll({ where: { libraryId: library.id, name: 'Crescent City' } })
    expect(seriesRows).to.have.lengthOf(1)
    const links = await Database.bookSeriesModel.findAll({ where: { bookId: book.id, seriesId: series.id } })
    expect(links).to.have.lengthOf(1)
  })

  it('does not throw when bookAuthor link already exists from a concurrent quick match', async () => {
    const author = await Database.authorModel.create({ name: 'Sarah Maas', libraryId: library.id })
    await Database.bookAuthorModel.create({ bookId: book.id, authorId: author.id })

    const result = await Scanner.quickMatchBookBuildUpdatePayload(
      apiRouterCtx,
      libraryItem,
      {
        author: ['Sarah Maas']
      },
      {}
    )

    expect(result.hasAuthorUpdates).to.be.true
    expect(libraryItem.media.authors).to.have.lengthOf(1)
    expect(libraryItem.media.authors[0].id).to.equal(author.id)

    const links = await Database.bookAuthorModel.findAll({ where: { bookId: book.id, authorId: author.id } })
    expect(links).to.have.lengthOf(1)
  })
})

describe('Scanner.quickMatchLibraryItem socket events', () => {
  let itemEmitStub
  let episodesEmitStub

  function makeLibraryItem(mediaType) {
    return {
      id: 'li1',
      isBook: mediaType === 'book',
      isPodcast: mediaType === 'podcast',
      changed: sinon.stub(),
      save: sinon.stub().resolves(),
      saveMetadataFile: sinon.stub().resolves(),
      toOldJSONExpanded: () => ({ id: 'li1' }),
      media: {
        title: 'Title',
        feedURL: mediaType === 'podcast' ? 'https://example.com/feed.xml' : undefined,
        coverPath: '/cover.jpg',
        set: sinon.stub(),
        changed: () => ['title'],
        save: sinon.stub().resolves()
      }
    }
  }

  beforeEach(() => {
    sinon.stub(Logger, 'debug')
    itemEmitStub = sinon.stub(SocketAuthority, 'libraryItemEmitter')
    episodesEmitStub = sinon.stub(SocketAuthority, 'podcastEpisodesUpdatedEmitter')
  })

  afterEach(() => {
    sinon.restore()
  })

  it('sends v3 clients a minified podcast plus episodes_updated for the matched episodes', async () => {
    const libraryItem = makeLibraryItem('podcast')
    const updatedEpisodes = [{ id: 'ep1' }]
    sinon.stub(PodcastFinder, 'search').resolves([{}])
    sinon.stub(Scanner, 'quickMatchPodcastBuildUpdatePayload').returns({ title: 'Matched' })
    sinon.stub(Scanner, 'quickMatchPodcastEpisodes').resolves(updatedEpisodes)

    await Scanner.quickMatchLibraryItem({}, libraryItem, { overrideCover: false, overrideDetails: true })

    expect(itemEmitStub.calledOnceWith('item_updated', libraryItem, { v3: 'minified' })).to.be.true
    expect(episodesEmitStub.calledOnceWith(libraryItem, updatedEpisodes)).to.be.true
  })

  it('does not send episodes_updated when no podcast episodes were matched', async () => {
    const libraryItem = makeLibraryItem('podcast')
    sinon.stub(PodcastFinder, 'search').resolves([{}])
    sinon.stub(Scanner, 'quickMatchPodcastBuildUpdatePayload').returns({ title: 'Matched' })
    sinon.stub(Scanner, 'quickMatchPodcastEpisodes').resolves([])

    await Scanner.quickMatchLibraryItem({}, libraryItem, { overrideCover: false, overrideDetails: true })

    expect(itemEmitStub.calledOnceWith('item_updated', libraryItem, { v3: 'minified' })).to.be.true
    expect(episodesEmitStub.called).to.be.false
  })

  it('keeps sending v3 clients the expanded item for books', async () => {
    const libraryItem = makeLibraryItem('book')
    sinon.stub(BookFinder, 'search').resolves([{}])
    sinon.stub(Scanner, 'quickMatchBookBuildUpdatePayload').resolves({ updatePayload: { title: 'Matched' } })

    await Scanner.quickMatchLibraryItem({}, libraryItem, { overrideCover: false, overrideDetails: true })

    expect(itemEmitStub.calledOnceWith('item_updated', libraryItem, { v3: 'expanded' })).to.be.true
    expect(episodesEmitStub.called).to.be.false
  })
})
