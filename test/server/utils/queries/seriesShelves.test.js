const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../../server/Database')
const Logger = require('../../../../server/Logger')
const libraryFilters = require('../../../../server/utils/queries/libraryFilters')
const libraryItemsBookFilters = require('../../../../server/utils/queries/libraryItemsBookFilters')

const DAY = 24 * 60 * 60 * 1000

describe('series shelves', () => {
  let library
  let libraryFolder
  let user
  let otherUser

  const createUser = (username) => {
    return Database.userModel.create({
      username,
      pash: 'hash',
      token: `token-${username}`,
      type: 'root',
      isActive: true,
      permissions: Database.userModel.getDefaultPermissionsForUserType('root'),
      bookmarks: [],
      extraData: {}
    })
  }

  /**
   * @param {string} name
   * @param {[string|null, 'finished'|'in-progress'|'ebook-in-progress'|'untouched'][]} books sequence and state
   * @param {import('../../../../server/models/User')} [progressUser]
   * @returns {Promise<{ series: import('../../../../server/models/Series'), libraryItemIds: Object<string, string> }>}
   */
  const createSeries = async (name, books, progressUser = user) => {
    const series = await Database.seriesModel.create({ name, libraryId: library.id })
    const libraryItemIds = {}
    for (const [sequence, state] of books) {
      const title = `${name} ${sequence ?? 'extra'}`
      const book = await Database.bookModel.create({ title, explicit: false, audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
      const libraryItem = await Database.libraryItemModel.create({ path: `/test/${title}`, isFile: false, libraryFiles: [], mediaId: book.id, mediaType: 'book', libraryId: library.id, libraryFolderId: libraryFolder.id })
      await Database.bookSeriesModel.create({ bookId: book.id, seriesId: series.id, sequence })
      libraryItemIds[sequence ?? 'extra'] = libraryItem.id

      if (state !== 'untouched') {
        await Database.mediaProgressModel.create({
          userId: progressUser.id,
          mediaItemId: book.id,
          mediaItemType: 'book',
          duration: 1000,
          currentTime: state === 'in-progress' ? 400 : 0,
          ebookProgress: state === 'ebook-in-progress' ? 0.4 : null,
          isFinished: state === 'finished'
        })
      }
    }
    return { series, libraryItemIds }
  }

  /** Move every timestamp of a series, its books and their progress back in time */
  const ageSeries = async (series, days) => {
    const replacements = { seriesId: series.id, date: new Date(Date.now() - days * DAY) }
    await Database.sequelize.query('UPDATE series SET createdAt = :date, updatedAt = :date WHERE id = :seriesId', { replacements })
    await Database.sequelize.query('UPDATE bookSeries SET createdAt = :date WHERE seriesId = :seriesId', { replacements })
    await Database.sequelize.query('UPDATE libraryItems SET createdAt = :date, updatedAt = :date WHERE mediaId IN (SELECT bookId FROM bookSeries WHERE seriesId = :seriesId)', { replacements })
    await Database.sequelize.query('UPDATE mediaProgresses SET createdAt = :date, updatedAt = :date WHERE mediaItemId IN (SELECT bookId FROM bookSeries WHERE seriesId = :seriesId)', { replacements })
  }

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()

    library = await Database.libraryModel.create({ name: 'Test Library', mediaType: 'book', settings: Database.libraryModel.getDefaultLibrarySettingsForMediaType('book') })
    libraryFolder = await Database.libraryFolderModel.create({ path: '/test', libraryId: library.id })
    user = await createUser('listener')
    otherUser = await createUser('someone-else')

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  describe('getContinueSeriesLibraryItems', () => {
    const getShelf = async () => {
      const { libraryItems, count } = await libraryItemsBookFilters.getContinueSeriesLibraryItems(library, user, [], 10, 0)
      return { ids: libraryItems.map((li) => li.id), count }
    }

    it('shows the next book of a series read in order', async () => {
      const { libraryItemIds } = await createSeries('In Order', [
        ['1', 'finished'],
        ['2', 'finished'],
        ['3', 'untouched'],
        ['4', 'untouched']
      ])

      const shelf = await getShelf()
      expect(shelf.ids).to.deep.equal([libraryItemIds['3']])
      expect(shelf.count).to.equal(1)
    })

    it('is not blocked by a half played book behind the furthest finished book', async () => {
      const { libraryItemIds } = await createSeries('Stale Book Three', [
        ['1', 'finished'],
        ['2', 'finished'],
        ['3', 'in-progress'],
        ['4', 'finished'],
        ['5', 'finished'],
        ['6', 'finished'],
        ['7', 'untouched'],
        ['8', 'untouched']
      ])

      const shelf = await getShelf()
      expect(shelf.ids).to.deep.equal([libraryItemIds['7']])
    })

    it('leaves a series off the shelf while the next book is in progress', async () => {
      await createSeries('Reading Book Two', [
        ['1', 'finished'],
        ['2', 'in-progress'],
        ['3', 'untouched']
      ])

      const shelf = await getShelf()
      expect(shelf.ids).to.deep.equal([])
      expect(shelf.count).to.equal(0)
    })

    it('counts ebook progress as in progress', async () => {
      await createSeries('Reading Ebook Two', [
        ['1', 'finished'],
        ['2', 'ebook-in-progress'],
        ['3', 'untouched']
      ])

      const shelf = await getShelf()
      expect(shelf.ids).to.deep.equal([])
    })

    it('lets an in progress book without a sequence block the series', async () => {
      await createSeries('Unknown Position', [
        ['1', 'finished'],
        [null, 'in-progress'],
        ['2', 'untouched']
      ])

      const shelf = await getShelf()
      expect(shelf.ids).to.deep.equal([])
    })

    it('shows the first not started book, even one that was skipped', async () => {
      const { libraryItemIds } = await createSeries('Skipped Two', [
        ['1', 'finished'],
        ['2', 'untouched'],
        ['3', 'finished'],
        ['4', 'untouched'],
        [null, 'untouched']
      ])

      const shelf = await getShelf()
      expect(shelf.ids).to.deep.equal([libraryItemIds['2']])
    })

    it('shows the book after the furthest finished book when the library only shows later books', async () => {
      library.settings = { ...library.settings, onlyShowLaterBooksInContinueSeries: true }
      const { libraryItemIds } = await createSeries('Skipped Two', [
        ['1', 'finished'],
        ['2', 'untouched'],
        ['3', 'finished'],
        ['4', 'untouched']
      ])

      const shelf = await getShelf()
      expect(shelf.ids).to.deep.equal([libraryItemIds['4']])
    })

    it('compares sequences as numbers when the library only shows later books', async () => {
      library.settings = { ...library.settings, onlyShowLaterBooksInContinueSeries: true }
      const { libraryItemIds } = await createSeries('Long Series', [
        ['9', 'finished'],
        ['9.5', 'untouched'],
        ['10', 'finished'],
        ['11', 'untouched']
      ])

      const shelf = await getShelf()
      expect(shelf.ids).to.deep.equal([libraryItemIds['11']])
    })

    it('leaves out a series with no later book when the library only shows later books', async () => {
      library.settings = { ...library.settings, onlyShowLaterBooksInContinueSeries: true }
      await createSeries('Started Late', [
        ['1', 'untouched'],
        ['2', 'finished'],
        ['3', 'finished']
      ])
      const { libraryItemIds } = await createSeries('Has Later Book', [
        ['1', 'untouched'],
        ['2', 'finished'],
        ['3', 'untouched']
      ])

      const shelf = await getShelf()
      expect(shelf.ids).to.deep.equal([libraryItemIds['3']])
      expect(shelf.count).to.equal(1)
    })

    it('leaves a series off the shelf when every unfinished book is in progress', async () => {
      await createSeries('Nothing Left To Start', [
        ['1', 'finished'],
        ['2', 'in-progress'],
        ['3', 'finished']
      ])

      const shelf = await getShelf()
      expect(shelf.ids).to.deep.equal([])
    })

    it('ignores series the user has not finished a book in, and progress of other users', async () => {
      await createSeries('Not Started', [
        ['1', 'untouched'],
        ['2', 'untouched']
      ])
      await createSeries('Only Started', [
        ['1', 'in-progress'],
        ['2', 'untouched']
      ])
      await createSeries(
        'Someone Else Finished',
        [
          ['1', 'finished'],
          ['2', 'untouched']
        ],
        otherUser
      )

      const shelf = await getShelf()
      expect(shelf.ids).to.deep.equal([])
    })

    it('puts the most recently played series first', async () => {
      const older = await createSeries('Played Last Month', [
        ['1', 'finished'],
        ['2', 'untouched']
      ])
      await ageSeries(older.series, 30)
      const newer = await createSeries('Played Today', [
        ['1', 'finished'],
        ['2', 'untouched']
      ])

      const shelf = await getShelf()
      expect(shelf.ids).to.deep.equal([newer.libraryItemIds['2'], older.libraryItemIds['2']])
    })
  })

  describe('getSeriesMostRecentlyAdded', () => {
    const getShelf = async () => {
      const { series, count } = await libraryFilters.getSeriesMostRecentlyAdded(library, user, [], 5)
      return { names: series.map((s) => s.name), count }
    }

    it('lists a newly created series', async () => {
      await createSeries('New Series', [['1', 'untouched']])

      const shelf = await getShelf()
      expect(shelf.names).to.deep.equal(['New Series'])
      expect(shelf.count).to.equal(1)
    })

    it('drops a series with nothing new in the last 60 days', async () => {
      const { series } = await createSeries('Old Series', [
        ['1', 'finished'],
        ['2', 'untouched']
      ])
      await ageSeries(series, 90)

      const shelf = await getShelf()
      expect(shelf.names).to.deep.equal([])
      expect(shelf.count).to.equal(0)
    })

    it('lists an old series when a book is added to it', async () => {
      const { series } = await createSeries('Old Series', [['1', 'untouched']])
      await ageSeries(series, 90)

      const book = await Database.bookModel.create({ title: 'Old Series 2', explicit: false, audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
      await Database.libraryItemModel.create({ path: '/test/Old Series 2', isFile: false, libraryFiles: [], mediaId: book.id, mediaType: 'book', libraryId: library.id, libraryFolderId: libraryFolder.id })
      await Database.bookSeriesModel.create({ bookId: book.id, seriesId: series.id, sequence: '2' })

      const shelf = await getShelf()
      expect(shelf.names).to.deep.equal(['Old Series'])
    })

    it('lists an old series the user played, but not one somebody else played', async () => {
      const mine = await createSeries('Old Series I Play', [['1', 'untouched']])
      const theirs = await createSeries('Old Series They Play', [['1', 'untouched']])
      await ageSeries(mine.series, 90)
      await ageSeries(theirs.series, 90)

      for (const [progressUser, { series }] of [
        [user, mine],
        [otherUser, theirs]
      ]) {
        const bookSeries = await Database.bookSeriesModel.findOne({ where: { seriesId: series.id } })
        await Database.mediaProgressModel.create({ userId: progressUser.id, mediaItemId: bookSeries.bookId, mediaItemType: 'book', duration: 1000, currentTime: 400, isFinished: false })
      }

      const shelf = await getShelf()
      expect(shelf.names).to.deep.equal(['Old Series I Play'])
    })

    it('orders by latest activity rather than by when the series was created', async () => {
      const created10 = await createSeries('Created 10 Days Ago', [['1', 'untouched']])
      const created40 = await createSeries('Created 40 Days Ago, Played Today', [['1', 'untouched']])
      const created20 = await createSeries('Created 20 Days Ago', [['1', 'untouched']])
      await ageSeries(created10.series, 10)
      await ageSeries(created40.series, 40)
      await ageSeries(created20.series, 20)

      const bookSeries = await Database.bookSeriesModel.findOne({ where: { seriesId: created40.series.id } })
      await Database.mediaProgressModel.create({ userId: user.id, mediaItemId: bookSeries.bookId, mediaItemType: 'book', duration: 1000, currentTime: 400, isFinished: false })

      const shelf = await getShelf()
      expect(shelf.names).to.deep.equal(['Created 40 Days Ago, Played Today', 'Created 10 Days Ago', 'Created 20 Days Ago'])
    })
  })
})
