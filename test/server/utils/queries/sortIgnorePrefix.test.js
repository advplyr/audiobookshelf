const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../../server/Database')
const Logger = require('../../../../server/Logger')
const { getTitleIgnorePrefix } = require('../../../../server/utils/index')
const libraryItemsBookFilters = require('../../../../server/utils/queries/libraryItemsBookFilters')
const libraryItemsPodcastFilters = require('../../../../server/utils/queries/libraryItemsPodcastFilters')
const seriesFilters = require('../../../../server/utils/queries/seriesFilters')
const libraryHelpers = require('../../../../server/utils/libraryHelpers')

describe('Explicit ignore-prefix sorting', () => {
  let bookLibrary
  let bookFolder
  let podcastLibrary
  let podcastFolder
  let adminUser

  async function createBookItem(title, pathSlug) {
    const titleIgnorePrefix = getTitleIgnorePrefix(title)
    const book = await Database.bookModel.create({
      title,
      titleIgnorePrefix,
      explicit: false,
      audioFiles: [],
      tags: [],
      narrators: [],
      genres: [],
      chapters: []
    })
    const libraryItem = await Database.libraryItemModel.create({
      path: `/books/${pathSlug}`,
      relPath: pathSlug,
      isFile: false,
      libraryFiles: [],
      mediaId: book.id,
      mediaType: 'book',
      libraryId: bookLibrary.id,
      libraryFolderId: bookFolder.id,
      title,
      titleIgnorePrefix
    })
    return { book, libraryItem }
  }

  async function createPodcastItem(title, pathSlug) {
    const titleIgnorePrefix = getTitleIgnorePrefix(title)
    const podcast = await Database.podcastModel.create({
      title,
      titleIgnorePrefix,
      explicit: false,
      tags: [],
      genres: []
    })
    const libraryItem = await Database.libraryItemModel.create({
      path: `/podcasts/${pathSlug}`,
      relPath: pathSlug,
      isFile: false,
      libraryFiles: [],
      mediaId: podcast.id,
      mediaType: 'podcast',
      libraryId: podcastLibrary.id,
      libraryFolderId: podcastFolder.id,
      title,
      titleIgnorePrefix
    })
    return { podcast, libraryItem }
  }

  async function createSeriesWithBooks(name, bookItems) {
    const series = await Database.seriesModel.create({
      name,
      nameIgnorePrefix: getTitleIgnorePrefix(name),
      libraryId: bookLibrary.id
    })
    for (let i = 0; i < bookItems.length; i++) {
      await Database.bookSeriesModel.create({
        bookId: bookItems[i].book.id,
        seriesId: series.id,
        sequence: String(i + 1)
      })
    }
    return series
  }

  beforeEach(async () => {
    global.ServerSettings = {
      sortingIgnorePrefix: false,
      sortingPrefixes: ['the', 'a', 'an']
    }
    Database.serverSettings = global.ServerSettings
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()

    bookLibrary = await Database.libraryModel.create({ name: 'Books', mediaType: 'book', settings: {} })
    bookFolder = await Database.libraryFolderModel.create({ path: '/books', libraryId: bookLibrary.id })

    podcastLibrary = await Database.libraryModel.create({ name: 'Podcasts', mediaType: 'podcast', settings: {} })
    podcastFolder = await Database.libraryFolderModel.create({ path: '/podcasts', libraryId: podcastLibrary.id })

    adminUser = await Database.userModel.create({
      username: 'admin',
      pash: 'hash',
      token: 'token',
      type: 'admin',
      isActive: true,
      permissions: Database.userModel.getDefaultPermissionsForUserType('admin'),
      bookmarks: [],
      extraData: {}
    })

    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.close()
  })

  describe('libraryItemsBookFilters', () => {
    it('sorts books by media.metadata.titleIgnorePrefix ASC and DESC even when sortingIgnorePrefix is disabled', async () => {
      await createBookItem('The Zebra', 'zebra')
      await createBookItem('Middle Book', 'middle')
      await createBookItem('The Alpha', 'alpha')
      await createBookItem('A Beta', 'beta')

      const asc = await libraryItemsBookFilters.getFilteredLibraryItems(bookLibrary.id, adminUser, null, null, 'media.metadata.titleIgnorePrefix', false, false, [], 0, 0)
      expect(asc.libraryItems.map((li) => li.media.title)).to.deep.equal(['The Alpha', 'A Beta', 'Middle Book', 'The Zebra'])

      const desc = await libraryItemsBookFilters.getFilteredLibraryItems(bookLibrary.id, adminUser, null, null, 'media.metadata.titleIgnorePrefix', true, false, [], 0, 0)
      expect(desc.libraryItems.map((li) => li.media.title)).to.deep.equal(['The Zebra', 'Middle Book', 'A Beta', 'The Alpha'])
    })

    it('keeps media.metadata.title honoring the sortingIgnorePrefix server setting', async () => {
      await createBookItem('The Zebra', 'zebra')
      await createBookItem('Middle Book', 'middle')
      await createBookItem('The Alpha', 'alpha')

      global.ServerSettings.sortingIgnorePrefix = false
      const withPrefix = await libraryItemsBookFilters.getFilteredLibraryItems(bookLibrary.id, adminUser, null, null, 'media.metadata.title', false, false, [], 0, 0)
      expect(withPrefix.libraryItems.map((li) => li.media.title)).to.deep.equal(['Middle Book', 'The Alpha', 'The Zebra'])

      global.ServerSettings.sortingIgnorePrefix = true
      const withoutPrefix = await libraryItemsBookFilters.getFilteredLibraryItems(bookLibrary.id, adminUser, null, null, 'media.metadata.title', false, false, [], 0, 0)
      expect(withoutPrefix.libraryItems.map((li) => li.media.title)).to.deep.equal(['The Alpha', 'Middle Book', 'The Zebra'])
    })

    it('sorts collapsed series by nameIgnorePrefix and standalone books by titleIgnorePrefix when sortBy is media.metadata.titleIgnorePrefix', async () => {
      await createBookItem('The Zebra Book', 'zebra')
      await createBookItem('Middle Book', 'middle')
      const seriesBook1 = await createBookItem('Series Entry 1', 'series-1')
      const seriesBook2 = await createBookItem('Series Entry 2', 'series-2')
      await createSeriesWithBooks('The Alpha Series', [seriesBook1, seriesBook2])

      global.ServerSettings.sortingIgnorePrefix = false

      const ignorePrefixResult = await libraryItemsBookFilters.getFilteredLibraryItems(bookLibrary.id, adminUser, null, null, 'media.metadata.titleIgnorePrefix', false, true, [], 0, 0)
      expect(ignorePrefixResult.libraryItems.map((li) => li.collapsedSeries?.name || li.media.title)).to.deep.equal(['The Alpha Series', 'Middle Book', 'The Zebra Book'])

      const titleResult = await libraryItemsBookFilters.getFilteredLibraryItems(bookLibrary.id, adminUser, null, null, 'media.metadata.title', false, true, [], 0, 0)
      expect(titleResult.libraryItems.map((li) => li.collapsedSeries?.name || li.media.title)).to.deep.equal(['Middle Book', 'The Alpha Series', 'The Zebra Book'])
    })
  })

  describe('libraryItemsPodcastFilters', () => {
    it('sorts podcasts by media.metadata.titleIgnorePrefix ASC and DESC even when sortingIgnorePrefix is disabled', async () => {
      await createPodcastItem('The Zebra Show', 'zebra')
      await createPodcastItem('Middle Cast', 'middle')
      await createPodcastItem('The Alpha Cast', 'alpha')

      const asc = await libraryItemsPodcastFilters.getFilteredLibraryItems(podcastLibrary.id, adminUser, null, null, 'media.metadata.titleIgnorePrefix', false, [], 0, 0)
      expect(asc.libraryItems.map((li) => li.media.title)).to.deep.equal(['The Alpha Cast', 'Middle Cast', 'The Zebra Show'])

      const desc = await libraryItemsPodcastFilters.getFilteredLibraryItems(podcastLibrary.id, adminUser, null, null, 'media.metadata.titleIgnorePrefix', true, [], 0, 0)
      expect(desc.libraryItems.map((li) => li.media.title)).to.deep.equal(['The Zebra Show', 'Middle Cast', 'The Alpha Cast'])
    })

    it('keeps media.metadata.title honoring the sortingIgnorePrefix server setting for podcasts', async () => {
      await createPodcastItem('The Zebra Show', 'zebra')
      await createPodcastItem('Middle Cast', 'middle')
      await createPodcastItem('The Alpha Cast', 'alpha')

      global.ServerSettings.sortingIgnorePrefix = false
      const withPrefix = await libraryItemsPodcastFilters.getFilteredLibraryItems(podcastLibrary.id, adminUser, null, null, 'media.metadata.title', false, [], 0, 0)
      expect(withPrefix.libraryItems.map((li) => li.media.title)).to.deep.equal(['Middle Cast', 'The Alpha Cast', 'The Zebra Show'])
    })
  })

  describe('seriesFilters', () => {
    it('sorts series by nameIgnorePrefix ASC and DESC even when sortingIgnorePrefix is disabled', async () => {
      const b1 = await createBookItem('Book 1', 'b1')
      const b2 = await createBookItem('Book 2', 'b2')
      const b3 = await createBookItem('Book 3', 'b3')

      await createSeriesWithBooks('The Zebra Saga', [b1])
      await createSeriesWithBooks('Middle Saga', [b2])
      await createSeriesWithBooks('The Alpha Saga', [b3])

      const asc = await seriesFilters.getFilteredSeries(bookLibrary, adminUser, null, 'nameIgnorePrefix', false, [], 10, 0)
      expect(asc.series.map((s) => s.name)).to.deep.equal(['The Alpha Saga', 'Middle Saga', 'The Zebra Saga'])

      const desc = await seriesFilters.getFilteredSeries(bookLibrary, adminUser, null, 'nameIgnorePrefix', true, [], 10, 0)
      expect(desc.series.map((s) => s.name)).to.deep.equal(['The Zebra Saga', 'Middle Saga', 'The Alpha Saga'])
    })

    it('keeps series sort=name honoring the sortingIgnorePrefix server setting', async () => {
      const b1 = await createBookItem('Book 1', 'b1')
      const b2 = await createBookItem('Book 2', 'b2')
      const b3 = await createBookItem('Book 3', 'b3')

      await createSeriesWithBooks('The Zebra Saga', [b1])
      await createSeriesWithBooks('Middle Saga', [b2])
      await createSeriesWithBooks('The Alpha Saga', [b3])

      global.ServerSettings.sortingIgnorePrefix = false
      const withPrefix = await seriesFilters.getFilteredSeries(bookLibrary, adminUser, null, 'name', false, [], 10, 0)
      expect(withPrefix.series.map((s) => s.name)).to.deep.equal(['Middle Saga', 'The Alpha Saga', 'The Zebra Saga'])

      global.ServerSettings.sortingIgnorePrefix = true
      const withoutPrefix = await seriesFilters.getFilteredSeries(bookLibrary, adminUser, null, 'name', false, [], 10, 0)
      expect(withoutPrefix.series.map((s) => s.name)).to.deep.equal(['The Alpha Saga', 'Middle Saga', 'The Zebra Saga'])
    })
  })

  describe('libraryHelpers.handleCollapseSubseries', () => {
    it('sorts collapsed subseries items by media.metadata.titleIgnorePrefix when sortingIgnorePrefix is disabled', async () => {
      const zebraBook = await createBookItem('The Zebra Book', 'zebra')
      const middleBook = await createBookItem('Middle Book', 'middle')
      const sub1 = await createBookItem('Sub Book 1', 'sub-1')
      const sub2 = await createBookItem('Sub Book 2', 'sub-2')

      const parentSeries = await createSeriesWithBooks('Parent Series', [zebraBook, middleBook, sub1, sub2])
      await createSeriesWithBooks('The Alpha Subseries', [sub1, sub2])

      const payload = {
        sortBy: 'media.metadata.titleIgnorePrefix',
        sortDesc: false,
        limit: 0,
        page: 0
      }

      const results = await libraryHelpers.handleCollapseSubseries(payload, parentSeries.id, adminUser, bookLibrary)
      expect(Logger.warn.called).to.be.false
      expect(results.map((item) => item.collapsedSeries?.name || item.media.metadata.title)).to.deep.equal(['The Alpha Subseries', 'Middle Book', 'The Zebra Book'])
    })
  })
})
