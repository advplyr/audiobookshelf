const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const LibraryController = require('../../../server/controllers/LibraryController')

describe('Collection list', () => {
  let library
  let adminUser
  let restrictedUser
  /** @type {Object<string, import('../../../server/models/LibraryItem')>} */
  let items
  /** @type {Object<string, import('../../../server/models/Collection')>} */
  let collections
  let originalServerSettings
  /** @type {string[]} SQL statements run since the last reset */
  const sqlLog = []

  /**
   * @param {string} title
   * @param {Object} [options]
   */
  async function createBookItem(title, { tags = [], explicit = false, duration = 0, audioFiles = [] } = {}) {
    const libraryFolder = await Database.libraryFolderModel.findOne({ where: { libraryId: library.id } })
    const book = await Database.bookModel.create({ title, explicit, duration, audioFiles, tags, narrators: [], genres: [], chapters: [] })
    return Database.libraryItemModel.create({
      path: `/test-lib/${title}`,
      relPath: title,
      isFile: false,
      libraryFiles: [{ ino: `${title}-file`, metadata: { filename: 'track.mp3', ext: '.mp3', path: `/test-lib/${title}/track.mp3`, relPath: 'track.mp3' } }],
      mediaId: book.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })
  }

  /**
   * @param {string} name
   * @param {number} day - used for createdAt
   * @param {import('../../../server/models/LibraryItem')[]} libraryItems
   */
  async function createCollection(name, day, libraryItems) {
    const collection = await Database.collectionModel.create({ name, libraryId: library.id, createdAt: new Date(Date.UTC(2024, 0, day)) })
    for (let i = 0; i < libraryItems.length; i++) {
      await Database.collectionBookModel.create({ collectionId: collection.id, bookId: libraryItems[i].mediaId, order: i + 1 })
    }
    return collection
  }

  async function createUser(username, type, permissions) {
    return Database.userModel.create({
      username,
      pash: 'hash',
      token: `${username}-token`,
      type,
      isActive: true,
      permissions,
      bookmarks: [],
      extraData: {}
    })
  }

  /**
   * Run GET /api/libraries/:id/collections through LibraryController.middleware
   *
   * @param {Object<string, string>} query
   * @param {import('../../../server/models/User')} [user]
   */
  async function getCollections(query = {}, user = adminUser) {
    const req = { params: { id: library.id }, query: { ...query }, user }
    const res = {
      statusCode: 200,
      body: null,
      status(code) {
        this.statusCode = code
        return this
      },
      sendStatus(code) {
        this.statusCode = code
        return this
      },
      send(body) {
        this.body = body
        return this
      },
      json(body) {
        // Round trip to compare with what clients receive
        this.body = JSON.parse(JSON.stringify(body))
        return this
      }
    }
    let nextCalled = false
    await LibraryController.middleware(req, res, () => {
      nextCalled = true
    })
    if (nextCalled) {
      await LibraryController.getCollectionsForLibrary(req, res)
    }
    return res
  }

  const names = (res) => res.body.results.map((c) => c.name)

  /**
   * @param {Object} res
   * @param {string} collectionId
   */
  const findCollection = (res, collectionId) => res.body.results.find((c) => c.id === collectionId)

  /**
   * Get the SQL statements run by a collection list load
   *
   * @param {import('../../../server/models/User')} user
   * @param {import('../../../server/models/Collection').CollectionListOptions} options
   * @returns {Promise<string[]>}
   */
  async function getCollectionListSql(user, options) {
    sqlLog.length = 0
    await Database.collectionModel.getCollectionsListForUser(user, { libraryId: library.id, ...options })
    return [...sqlLog]
  }

  beforeEach(async () => {
    global.ServerSettings = {}
    originalServerSettings = Database.serverSettings
    sqlLog.length = 0
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: (sql) => sqlLog.push(sql) })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')

    library = await Database.libraryModel.create({ name: 'Test Library', mediaType: 'book' })
    await Database.libraryFolderModel.create({ path: '/test-lib', libraryId: library.id })

    items = {
      alpha: await createBookItem('Alpha', {
        duration: 100,
        audioFiles: [{ index: 1, ino: 'alpha-1', duration: 100, metadata: { filename: 'track.mp3', ext: '.mp3', path: '/test-lib/Alpha/track.mp3', relPath: 'track.mp3', size: 1000 } }]
      }),
      beta: await createBookItem('Beta', { duration: 200 }),
      gamma: await createBookItem('Gamma', { duration: 300, tags: ['allowed'] }),
      explicit: await createBookItem('Explicit', { duration: 1000, explicit: true }),
      tagged: await createBookItem('Tagged', { duration: 2000, tags: ['restricted'] })
    }

    // Alpha has multiple authors and series (ids and createdAt in the same order to keep the legacy load deterministic)
    const authorOne = await Database.authorModel.create({ id: '00000000-0000-4000-8000-000000000001', name: 'Author One', libraryId: library.id })
    const authorTwo = await Database.authorModel.create({ id: '00000000-0000-4000-8000-000000000002', name: 'Author Two', libraryId: library.id })
    await Database.bookAuthorModel.create({ bookId: items.alpha.mediaId, authorId: authorOne.id, createdAt: new Date(Date.UTC(2024, 0, 1)) })
    await Database.bookAuthorModel.create({ bookId: items.alpha.mediaId, authorId: authorTwo.id, createdAt: new Date(Date.UTC(2024, 0, 2)) })
    const seriesA = await Database.seriesModel.create({ id: '00000000-0000-4000-8000-000000000011', name: 'Series A', libraryId: library.id })
    const seriesB = await Database.seriesModel.create({ id: '00000000-0000-4000-8000-000000000012', name: 'Series B', libraryId: library.id })
    await Database.bookSeriesModel.create({ bookId: items.alpha.mediaId, seriesId: seriesA.id, sequence: '1', createdAt: new Date(Date.UTC(2024, 0, 1)) })
    await Database.bookSeriesModel.create({ bookId: items.alpha.mediaId, seriesId: seriesB.id, sequence: '2.5', createdAt: new Date(Date.UTC(2024, 0, 2)) })

    collections = {
      book10: await createCollection('Book 10', 1, [items.alpha, items.beta, items.gamma]),
      book2: await createCollection('book 2', 2, [items.beta]),
      theBook3: await createCollection('The Book 3', 3, [items.gamma, items.explicit, items.tagged]),
      restrictedOnly: await createCollection('Restricted Only', 4, [items.explicit, items.tagged]),
      empty: await createCollection('Empty', 5, [])
    }
    // lastUpdate in reverse order of createdAt
    const updatedOrder = ['empty', 'restrictedOnly', 'theBook3', 'book2', 'book10']
    for (let i = 0; i < updatedOrder.length; i++) {
      await Database.sequelize.query('UPDATE collections SET updatedAt = :updatedAt WHERE id = :id', {
        replacements: { updatedAt: new Date(Date.UTC(2024, 1, i + 1)), id: collections[updatedOrder[i]].id }
      })
    }

    adminUser = await createUser('admin', 'root', Database.userModel.getDefaultPermissionsForUserType('root'))

    const permissions = Database.userModel.getDefaultPermissionsForUserType('user')
    permissions.accessExplicitContent = false
    permissions.accessAllTags = false
    permissions.itemTagsSelected = ['allowed']
    permissions.selectedTagsNotAccessible = false
    restrictedUser = await createUser('restricted', 'user', permissions)
  })

  afterEach(async () => {
    sinon.restore()
    Database.serverSettings = originalServerSettings
    global.ServerSettings = {}
    await Database.sequelize.sync({ force: true })
  })

  describe('GET /api/libraries/:id/collections', () => {
    it('returns all collections in createdAt order by default', async () => {
      const res = await getCollections()

      expect(res.statusCode).to.equal(200)
      expect(names(res)).to.deep.equal(['Book 10', 'book 2', 'The Book 3', 'Restricted Only', 'Empty'])
      expect(res.body).to.include({ total: 5, limit: 0, page: 0, sortDesc: false, minified: false, include: '', books: 'expanded', bookLimit: null })
      expect(res.body.sortBy).to.be.undefined
      expect(res.body.results[0].numBooks).to.equal(3)
      expect(res.body.results[0].books.map((b) => b.id)).to.deep.equal([items.alpha.id, items.beta.id, items.gamma.id])
    })

    it('paginates with numeric limit and page from the middleware', async () => {
      const res = await getCollections({ limit: '2', page: '1' })

      expect(res.statusCode).to.equal(200)
      expect(res.body.total).to.equal(5)
      expect(res.body.limit).to.equal(2)
      expect(res.body.page).to.equal(1)
      expect(names(res)).to.deep.equal(['The Book 3', 'Restricted Only'])

      const lastPage = await getCollections({ limit: '2', page: '2' })
      expect(names(lastPage)).to.deep.equal(['Empty'])
    })

    it('sorts by name naturally and case-insensitively', async () => {
      const res = await getCollections({ sort: 'name' })

      expect(res.body.sortBy).to.equal('name')
      expect(names(res)).to.deep.equal(['book 2', 'Book 10', 'Empty', 'Restricted Only', 'The Book 3'])

      const desc = await getCollections({ sort: 'name', desc: '1' })
      expect(desc.body.sortDesc).to.be.true
      expect(names(desc)).to.deep.equal(['The Book 3', 'Restricted Only', 'Empty', 'Book 10', 'book 2'])
    })

    it('sorts by name ignoring prefixes when sortingIgnorePrefix is enabled', async () => {
      Database.serverSettings = { sortingIgnorePrefix: true }
      global.ServerSettings = { sortingPrefixes: ['the', 'a'] }

      const res = await getCollections({ sort: 'name' })

      expect(names(res)).to.deep.equal(['book 2', 'The Book 3', 'Book 10', 'Empty', 'Restricted Only'])
    })

    it('reverses the default order with desc', async () => {
      const res = await getCollections({ desc: '1' })

      expect(names(res)).to.deep.equal(['Empty', 'Restricted Only', 'The Book 3', 'book 2', 'Book 10'])
    })

    it('sorts by numBooks and totalDuration with natural name as tie breaker', async () => {
      const byNumBooks = await getCollections({ sort: 'numBooks' })
      expect(names(byNumBooks)).to.deep.equal(['Empty', 'book 2', 'Restricted Only', 'Book 10', 'The Book 3'])

      const byDuration = await getCollections({ sort: 'totalDuration' })
      expect(names(byDuration)).to.deep.equal(['Empty', 'book 2', 'Book 10', 'Restricted Only', 'The Book 3'])

      const byDurationDesc = await getCollections({ sort: 'totalDuration', desc: '1' })
      expect(names(byDurationDesc)).to.deep.equal(['The Book 3', 'Restricted Only', 'Book 10', 'book 2', 'Empty'])
    })

    it('sorts by addedAt and lastUpdate including aliases', async () => {
      const byAddedAt = await getCollections({ sort: 'createdAt', desc: '1' })
      expect(byAddedAt.body.sortBy).to.equal('addedAt')
      expect(names(byAddedAt)).to.deep.equal(['Empty', 'Restricted Only', 'The Book 3', 'book 2', 'Book 10'])

      const byLastUpdate = await getCollections({ sort: 'updatedAt' })
      expect(byLastUpdate.body.sortBy).to.equal('lastUpdate')
      expect(names(byLastUpdate)).to.deep.equal(['Empty', 'Restricted Only', 'The Book 3', 'book 2', 'Book 10'])
    })

    it('uses the default order for unknown sort keys', async () => {
      const res = await getCollections({ sort: 'bogus' })

      expect(res.body.sortBy).to.equal('bogus')
      expect(names(res)).to.deep.equal(['Book 10', 'book 2', 'The Book 3', 'Restricted Only', 'Empty'])
    })

    it('limits books per collection with bookLimit without changing numBooks', async () => {
      const res = await getCollections({ bookLimit: '1' })
      const book10 = res.body.results.find((c) => c.id === collections.book10.id)
      expect(res.body.bookLimit).to.equal(1)
      expect(book10.books.map((b) => b.id)).to.deep.equal([items.alpha.id])
      expect(book10.numBooks).to.equal(3)

      const noBooks = await getCollections({ bookLimit: '0' })
      expect(noBooks.body.bookLimit).to.equal(0)
      for (const collection of noBooks.body.results) {
        expect(collection.books).to.deep.equal([])
      }
      expect(noBooks.body.results.find((c) => c.id === collections.book10.id).numBooks).to.equal(3)
    })

    it('returns 400 for an invalid bookLimit', async () => {
      for (const bookLimit of ['abc', '-1', '1.5', '']) {
        const res = await getCollections({ bookLimit })
        expect(res.statusCode, `bookLimit=${bookLimit}`).to.equal(400)
      }
    })

    it('returns minified books with books=minified', async () => {
      const res = await getCollections({ books: 'minified' })

      expect(res.body.books).to.equal('minified')
      const alpha = res.body.results[0].books[0]
      expect(alpha.id).to.equal(items.alpha.id)
      expect(alpha).to.have.property('numFiles', 1)
      expect(alpha).to.not.have.property('libraryFiles')
      expect(alpha.media).to.have.property('numTracks', 1)
      expect(alpha.media).to.not.have.property('tracks')
      expect(alpha.media).to.not.have.property('audioFiles')
      expect(alpha.media.metadata.authorName).to.equal('Author One, Author Two')
    })

    it('keeps expanded books with tracks when minified=1', async () => {
      const res = await getCollections({ minified: '1', sort: 'name', limit: '1000' })

      expect(res.body.minified).to.be.true
      expect(res.body.books).to.equal('expanded')
      const alpha = res.body.results.find((c) => c.id === collections.book10.id).books[0]
      expect(alpha.libraryFiles).to.have.lengthOf(1)
      expect(alpha.media.audioFiles).to.have.lengthOf(1)
      expect(alpha.media.tracks).to.have.lengthOf(1)
      expect(alpha.media.tracks[0].contentUrl).to.equal(`/api/items/${items.alpha.id}/file/alpha-1`)
    })

    it('includes all visible library item ids with include=libraryitemids', async () => {
      const res = await getCollections({ include: 'libraryitemids', bookLimit: '1', books: 'minified' })

      const book10 = res.body.results.find((c) => c.id === collections.book10.id)
      expect(book10.libraryItemIds).to.deep.equal([items.alpha.id, items.beta.id, items.gamma.id])
      expect(book10.books).to.have.lengthOf(1)
      expect(res.body.results.find((c) => c.id === collections.empty.id).libraryItemIds).to.deep.equal([])

      const withoutInclude = await getCollections()
      expect(withoutInclude.body.results[0]).to.not.have.property('libraryItemIds')
    })

    it('filters books restricted by explicit and tag permissions', async () => {
      const res = await getCollections({ include: 'libraryitemids', sort: 'numBooks' }, restrictedUser)

      expect(res.statusCode).to.equal(200)
      // "Restricted Only" has books but none are visible, "Empty" has no books and stays visible
      expect(res.body.total).to.equal(4)
      expect(names(res)).to.deep.equal(['Empty', 'book 2', 'The Book 3', 'Book 10'])

      const theBook3 = res.body.results.find((c) => c.id === collections.theBook3.id)
      expect(theBook3.books.map((b) => b.id)).to.deep.equal([items.gamma.id])
      expect(theBook3.numBooks).to.equal(1)
      expect(theBook3.libraryItemIds).to.deep.equal([items.gamma.id])

      const byDuration = await getCollections({ sort: 'totalDuration', desc: '1' }, restrictedUser)
      expect(names(byDuration)).to.deep.equal(['Book 10', 'The Book 3', 'book 2', 'Empty'])

      const paged = await getCollections({ limit: '2', page: '1' }, restrictedUser)
      expect(paged.body.total).to.equal(4)
      expect(paged.body.results.map((c) => c.id)).to.deep.equal([collections.theBook3.id, collections.empty.id])
    })

    it('filters explicit books for users with access to all tags', async () => {
      const explicitRestrictedUser = await createUser('no-explicit', 'user', Database.userModel.getDefaultPermissionsForUserType('user'))

      const res = await getCollections({ include: 'libraryitemids' }, explicitRestrictedUser)

      expect(res.body.total).to.equal(5)
      const theBook3 = res.body.results.find((c) => c.id === collections.theBook3.id)
      expect(theBook3.libraryItemIds).to.deep.equal([items.gamma.id, items.tagged.id])
      expect(theBook3.numBooks).to.equal(2)
      const restrictedOnly = res.body.results.find((c) => c.id === collections.restrictedOnly.id)
      expect(restrictedOnly.books.map((b) => b.id)).to.deep.equal([items.tagged.id])
    })

    it('includes the open rss feed with include=rssfeed', async () => {
      const feed = await Database.feedModel.create({ slug: 'book-10', entityType: 'collection', entityId: collections.book10.id, title: 'Book 10', feedURL: '/feed/book-10' })
      // Feed for another entity type with the same id must be ignored
      await Database.feedModel.create({ slug: 'other', entityType: 'series', entityId: collections.book2.id, title: 'Other' })

      const res = await getCollections({ include: 'rssfeed' })

      const book10 = res.body.results.find((c) => c.id === collections.book10.id)
      expect(book10.rssFeed).to.include({ id: feed.id, slug: 'book-10', entityType: 'collection', entityId: collections.book10.id })
      expect(book10.rssFeed.episodes).to.deep.equal([])
      expect(res.body.results.find((c) => c.id === collections.book2.id)).to.not.have.property('rssFeed')

      const withoutInclude = await getCollections()
      expect(withoutInclude.body.results.find((c) => c.id === collections.book10.id)).to.not.have.property('rssFeed')
    })

    it('returns collections identical to the legacy include-based expanded load', async () => {
      const res = await getCollections()

      expect(res.body.results).to.have.lengthOf(5)
      for (const collectionJson of res.body.results) {
        // Legacy collection load does not order authors/series, compare books separately
        const collection = await Database.collectionModel.getExpandedById(collectionJson.id)
        const legacyJson = JSON.parse(JSON.stringify(collection.toOldJSONExpanded()))
        expect({ ...collectionJson, books: collectionJson.books.map((b) => b.id) }).to.deep.equal({ ...legacyJson, books: legacyJson.books.map((b) => b.id) })

        // Library item detail load orders authors/series by createdAt like the collection list
        for (const bookJson of collectionJson.books) {
          const libraryItem = await Database.libraryItemModel.getExpandedById(bookJson.id)
          expect(bookJson).to.deep.equal(JSON.parse(JSON.stringify(libraryItem.toOldJSONExpanded())))
        }
      }

      const alpha = res.body.results[0].books[0]
      expect(alpha.media.metadata.authors.map((a) => a.name)).to.deep.equal(['Author One', 'Author Two'])
      expect(alpha.media.metadata.series).to.deep.equal([
        { id: '00000000-0000-4000-8000-000000000011', name: 'Series A', sequence: '1' },
        { id: '00000000-0000-4000-8000-000000000012', name: 'Series B', sequence: '2.5' }
      ])
    })

    it('only loads books for the requested page and bookLimit', async () => {
      const spy = sinon.spy(Database.collectionModel, 'getLibraryItemsForBookIds')
      const loadedBookIds = () => spy.getCalls().flatMap((call) => call.args[0])

      await getCollections({ limit: '1', page: '1' }) // default order -> "book 2"
      expect(loadedBookIds()).to.deep.equal([items.beta.mediaId])

      spy.resetHistory()
      await getCollections({ limit: '1', page: '0', bookLimit: '1' }) // "Book 10"
      expect(loadedBookIds()).to.deep.equal([items.alpha.mediaId])

      spy.resetHistory()
      await getCollections({ bookLimit: '0' })
      expect(loadedBookIds()).to.deep.equal([])
    })

    it('loads books in chunks with the same result', async () => {
      const query = { books: 'minified', include: 'libraryitemids,rssfeed' }
      const unchunked = await getCollections(query)

      sinon.stub(Database.collectionModel, 'bookLoadChunkSize').value(2)
      const spy = sinon.spy(Database.collectionModel, 'getLibraryItemsForBookIds')
      const chunked = await getCollections(query)

      // 5 distinct books
      expect(spy.getCalls().map((call) => call.args[0].length)).to.deep.equal([2, 2, 1])
      expect(chunked.body).to.deep.equal(unchunked.body)
    })

    it('orders books by collection order', async () => {
      // Reordering a collection only changes the order column
      await Database.sequelize.query('UPDATE collectionBooks SET "order" = 4 - "order" WHERE collectionId = :id', { replacements: { id: collections.book10.id } })
      const expected = [items.gamma.id, items.beta.id, items.alpha.id]

      const res = await getCollections({ include: 'libraryitemids' })
      const book10 = findCollection(res, collections.book10.id)
      expect(book10.books.map((b) => b.id)).to.deep.equal(expected)
      expect(book10.libraryItemIds).to.deep.equal(expected)

      const limited = await getCollections({ books: 'minified', bookLimit: '1' })
      expect(findCollection(limited, collections.book10.id).books.map((b) => b.id)).to.deep.equal([items.gamma.id])
    })

    it('breaks book order ties by date added, matching single collection loads', async () => {
      // Concurrent adds can save the same order, books added in this order
      const addedOrder = [items.gamma, items.alpha, items.beta]
      for (let i = 0; i < addedOrder.length; i++) {
        await Database.sequelize.query('UPDATE collectionBooks SET "order" = 1, createdAt = :createdAt WHERE collectionId = :collectionId AND bookId = :bookId', {
          replacements: { createdAt: new Date(Date.UTC(2024, 2, i + 1)), collectionId: collections.book10.id, bookId: addedOrder[i].mediaId }
        })
      }
      const expected = addedOrder.map((li) => li.id)

      const res = await getCollections({ include: 'libraryitemids' })
      const book10 = findCollection(res, collections.book10.id)
      expect(book10.books.map((b) => b.id)).to.deep.equal(expected)
      expect(book10.libraryItemIds).to.deep.equal(expected)

      const expanded = await Database.collectionModel.getExpandedById(collections.book10.id)
      expect(expanded.toOldJSONExpanded().books.map((b) => b.id)).to.deep.equal(expected)
      const single = await collections.book10.getOldJsonExpanded(adminUser)
      expect(single.books.map((b) => b.id)).to.deep.equal(expected)
    })

    it('leaves out books removed while loading from books, numBooks and libraryItemIds', async () => {
      const getLibraryItemsForBookIds = Database.collectionModel.getLibraryItemsForBookIds.bind(Database.collectionModel)
      sinon.stub(Database.collectionModel, 'getLibraryItemsForBookIds').callsFake(async (bookIds) => {
        const libraryItemMap = await getLibraryItemsForBookIds(bookIds)
        // Removed after the collection books were loaded
        libraryItemMap.delete(items.beta.mediaId)
        return libraryItemMap
      })

      const res = await getCollections({ include: 'libraryitemids' })
      const book10 = findCollection(res, collections.book10.id)
      expect(book10.books.map((b) => b.id)).to.deep.equal([items.alpha.id, items.gamma.id])
      expect(book10.numBooks).to.equal(2)
      expect(book10.libraryItemIds).to.deep.equal([items.alpha.id, items.gamma.id])

      // Books after bookLimit are not loaded so they are still counted
      const limited = await getCollections({ include: 'libraryitemids', bookLimit: '1' })
      const limitedBook10 = findCollection(limited, collections.book10.id)
      expect(limitedBook10.books.map((b) => b.id)).to.deep.equal([items.alpha.id])
      expect(limitedBook10.numBooks).to.equal(3)
      expect(limitedBook10.libraryItemIds).to.deep.equal([items.alpha.id, items.beta.id, items.gamma.id])
    })

    it('skips books without a library item', async () => {
      const orphanBook = await Database.bookModel.create({ title: 'Orphan', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
      await Database.collectionBookModel.create({ collectionId: collections.book2.id, bookId: orphanBook.id, order: 2 })
      const orphanOnly = await Database.collectionModel.create({ name: 'Orphan Only', libraryId: library.id })
      await Database.collectionBookModel.create({ collectionId: orphanOnly.id, bookId: orphanBook.id, order: 1 })

      const res = await getCollections({ include: 'libraryitemids' })
      const book2 = findCollection(res, collections.book2.id)
      expect(book2.books.map((b) => b.id)).to.deep.equal([items.beta.id])
      expect(book2).to.include({ numBooks: 1 })
      expect(book2.libraryItemIds).to.deep.equal([items.beta.id])
      expect(findCollection(res, orphanOnly.id)).to.deep.include({ books: [], numBooks: 0, libraryItemIds: [] })

      // Single collection loads match the list
      const expanded = await Database.collectionModel.getExpandedById(collections.book2.id)
      expect(expanded.toOldJSONExpanded().books.map((b) => b.id)).to.deep.equal([items.beta.id])
      const single = await orphanOnly.getOldJsonExpanded(adminUser)
      expect(single).to.deep.include({ books: [], numBooks: 0 })
    })

    it('runs a constant number of queries without the authors x series join', async () => {
      const onePage = await getCollectionListSql(adminUser, { limit: 1, bookFormat: 'minified', bookLimit: 2 })
      const all = await getCollectionListSql(adminUser, {})
      const withFeeds = await getCollectionListSql(adminUser, { include: ['rssfeed'] })

      // collections, collection book stubs, books with library items, book authors, book series (+ feeds)
      expect(onePage).to.have.lengthOf(5)
      expect(all).to.have.lengthOf(5)
      expect(withFeeds).to.have.lengthOf(6)
      expect(all.filter((sql) => sql.includes('bookAuthors'))).to.have.lengthOf(1)
      expect(all.filter((sql) => sql.includes('bookSeries'))).to.have.lengthOf(1)
      expect(all.filter((sql) => sql.includes('bookAuthors') && sql.includes('bookSeries'))).to.deep.equal([])
    })

    it('only reads book columns that can change the result', async () => {
      const getStubSql = async (user, options = {}) => (await getCollectionListSql(user, { bookLimit: 0, ...options })).find((sql) => sql.includes('FROM collectionBooks'))

      const adminSql = await getStubSql(adminUser)
      expect(adminSql).to.not.include('JOIN books')
      expect(adminSql).to.not.include('b.tags')

      const durationSql = await getStubSql(adminUser, { sortBy: 'totalDuration' })
      expect(durationSql).to.include('b.duration')
      expect(durationSql).to.not.include('b.tags')

      const restrictedSql = await getStubSql(restrictedUser)
      expect(restrictedSql).to.include('b.tags').and.include('b.explicit')

      const explicitRestrictedUser = await createUser('no-explicit', 'user', Database.userModel.getDefaultPermissionsForUserType('user'))
      const explicitSql = await getStubSql(explicitRestrictedUser)
      expect(explicitSql).to.include('b.explicit')
      expect(explicitSql).to.not.include('b.tags')
    })
  })

  describe('GET /api/libraries/:id/playlists', () => {
    it('returns numeric limit and page', async () => {
      const res = { json: sinon.spy() }
      await LibraryController.getUserPlaylistsForLibrary({ query: { limit: '5', page: '1' }, user: adminUser, library }, res)

      expect(res.json.firstCall.args[0]).to.include({ total: 0, limit: 5, page: 1 })
    })
  })

  describe('Collection model', () => {
    it('getOldCollectionsJsonExpanded filters restricted books for the user', async () => {
      const results = await Database.collectionModel.getOldCollectionsJsonExpanded(restrictedUser)

      expect(results.map((c) => c.name)).to.deep.equal(['Book 10', 'book 2', 'The Book 3', 'Empty'])
      const allBookIds = results.flatMap((c) => c.books.map((b) => b.id))
      expect(allBookIds).to.not.include(items.explicit.id)
      expect(allBookIds).to.not.include(items.tagged.id)
      const theBook3 = results.find((c) => c.id === collections.theBook3.id)
      expect(theBook3.numBooks).to.equal(1)
      expect(theBook3.books[0].media).to.have.property('tracks')

      const unrestricted = await Database.collectionModel.getOldCollectionsJsonExpanded(adminUser, library.id)
      expect(unrestricted).to.have.lengthOf(5)
      expect(unrestricted.find((c) => c.id === collections.theBook3.id).numBooks).to.equal(3)
    })

    it('getOldCollectionsJsonExpanded includes rss feeds when requested', async () => {
      const feed = await Database.feedModel.create({ slug: 'book-2', entityType: 'collection', entityId: collections.book2.id, title: 'book 2' })

      const results = await Database.collectionModel.getOldCollectionsJsonExpanded(null, library.id, ['rssfeed'])

      expect(results.find((c) => c.id === collections.book2.id).rssFeed.id).to.equal(feed.id)
      expect(results.find((c) => c.id === collections.book10.id)).to.not.have.property('rssFeed')
    })

    it('toOldJSONExpanded includes numBooks', async () => {
      const collection = await Database.collectionModel.getExpandedById(collections.book10.id)
      const json = collection.toOldJSONExpanded()

      expect(json.numBooks).to.equal(3)
      expect(json.books).to.have.lengthOf(3)

      const restrictedJson = await collections.theBook3.getOldJsonExpanded(restrictedUser)
      expect(restrictedJson.numBooks).to.equal(1)
      expect(await collections.restrictedOnly.getOldJsonExpanded(restrictedUser)).to.be.null
    })

    it('canUserAccessBook applies tag and explicit restrictions', () => {
      const Collection = Database.collectionModel
      expect(Collection.canUserAccessBook(null, { tags: ['restricted'], explicit: true })).to.be.true
      expect(Collection.canUserAccessBook(restrictedUser, { tags: [], explicit: false })).to.be.true
      expect(Collection.canUserAccessBook(restrictedUser, { tags: ['allowed'], explicit: false })).to.be.true
      expect(Collection.canUserAccessBook(restrictedUser, { tags: ['restricted'], explicit: false })).to.be.false
      expect(Collection.canUserAccessBook(restrictedUser, { tags: [], explicit: true })).to.be.false
      expect(Collection.canUserAccessBook(adminUser, { tags: ['restricted'], explicit: true })).to.be.true
    })
  })
})
