const { DataTypes, Model, Sequelize, QueryTypes } = require('sequelize')
const { getTitleIgnorePrefix } = require('../utils')

const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/**
 * Sort keys supported by collection lists, including aliases, mapped to the normalized sort key
 */
const collectionListSortKeys = {
  name: 'name',
  addedAt: 'addedAt',
  createdAt: 'addedAt',
  lastUpdate: 'lastUpdate',
  updatedAt: 'lastUpdate',
  numBooks: 'numBooks',
  totalDuration: 'totalDuration'
}

/**
 * Lightweight book reference used to filter, count and sort collection lists without loading full book data
 * @typedef CollectionBookStub
 * @property {string} bookId
 * @property {string} libraryItemId
 * @property {string[]|null} tags
 * @property {boolean} explicit
 * @property {number} duration
 *
 * @typedef CollectionWithBookStubs
 * @property {Collection} collection - only base attributes are loaded
 * @property {CollectionBookStub[]} books - in collection order
 *
 * @typedef CollectionListEntry
 * @property {Collection} collection
 * @property {CollectionBookStub[]} books - books visible to the user, in collection order
 * @property {number} totalDuration - sum of visible books duration
 * @property {string} sortName
 *
 * @typedef CollectionListOptions
 * @property {string} [libraryId] - only collections in this library (all libraries when omitted)
 * @property {string|null} [sortBy] - normalized sort key from getCollectionListSortKey, default order (createdAt ASC) when null
 * @property {boolean} [sortDesc] - reverse the order
 * @property {boolean} [sortingIgnorePrefix] - ignore title prefixes ("The", "A") when sorting by name
 * @property {number} [limit] - collections per page, 0 for all
 * @property {number} [page] - 0-based page index, only used with limit
 * @property {'expanded'|'minified'} [bookFormat] - library item JSON format for books (default expanded)
 * @property {number|null} [bookLimit] - max books per collection (first N in collection order), null for all
 * @property {string[]} [include] - rssfeed, libraryitemids
 */

class Collection extends Model {
  /**
   * Max books loaded at once when expanding collection lists.
   * Full library item models are large (audioFiles, chapters, libraryFiles), only one chunk is kept in memory at a time.
   */
  static bookLoadChunkSize = 500

  constructor(values, options) {
    super(values, options)

    /** @type {UUIDV4} */
    this.id
    /** @type {string} */
    this.name
    /** @type {string} */
    this.description
    /** @type {UUIDV4} */
    this.libraryId
    /** @type {Date} */
    this.updatedAt
    /** @type {Date} */
    this.createdAt

    // Expanded properties

    /** @type {import('./Book').BookExpandedWithLibraryItem[]} - only set when expanded */
    this.books
  }

  /**
   * Get all toOldJSONExpanded, items filtered for user permissions
   * Collections are in default order (createdAt ASC) and include numBooks
   *
   * @param {import('./User')|null} user
   * @param {string} [libraryId]
   * @param {string[]} [include]
   * @returns {Promise<Object[]>}
   */
  static async getOldCollectionsJsonExpanded(user, libraryId, include) {
    const { collections } = await this.getCollectionsListForUser(user, { libraryId, include: include || [] })
    return collections
  }

  /**
   * Check if a book in a collection is visible to the user
   * A book is hidden when it has tags the user cannot access or it is explicit and the user cannot access explicit content.
   *
   * @param {import('./User')|null} user - null skips permission checks
   * @param {{ tags?: string[]|null, explicit?: boolean|null }} book
   * @returns {boolean}
   */
  static canUserAccessBook(user, book) {
    if (!user) return true
    if (book.tags?.length && !user.checkCanAccessLibraryItemWithTags(book.tags)) {
      return false
    }
    if (book.explicit === true && !user.canAccessExplicitContent) {
      return false
    }
    return true
  }

  /**
   * Normalize a collection list sort query param
   *
   * @param {string} [sort]
   * @returns {string|null} normalized sort key or null for the default order
   */
  static getCollectionListSortKey(sort) {
    if (typeof sort !== 'string' || !Object.hasOwn(collectionListSortKeys, sort)) return null
    return collectionListSortKeys[sort]
  }

  /**
   * Get collections with books for a user, filtered by user permissions, sorted and paginated.
   * Paging happens before full book data is loaded so only the books needed for the page are loaded and serialized.
   *
   * @param {import('./User')|null} user
   * @param {CollectionListOptions} [options]
   * @returns {Promise<{ collections: Object[], total: number }>}
   */
  static async getCollectionsListForUser(user, options = {}) {
    const { libraryId, sortBy = null, sortDesc = false, sortingIgnorePrefix = false, limit = 0, page = 0, bookFormat = 'expanded', bookLimit = null, include = [] } = options

    // Only load the book columns that can change the result for this user and sort
    const bookAttributes = []
    if (user && !user.permissions?.accessAllTags) bookAttributes.push('tags')
    if (user && !user.canAccessExplicitContent) bookAttributes.push('explicit')
    if (sortBy === 'totalDuration') bookAttributes.push('duration')

    const collectionsWithBooks = await this.getCollectionsWithBookStubs(libraryId, bookAttributes)
    let entries = this.filterAndSortCollectionList(user, collectionsWithBooks, { sortBy, sortDesc, sortingIgnorePrefix })

    const total = entries.length
    if (limit) {
      const startIndex = page * limit
      entries = entries.slice(startIndex, startIndex + limit)
    }

    const booksToLoad = entries.map((entry) => (bookLimit === null ? entry.books : entry.books.slice(0, bookLimit)))

    // A book can be in multiple collections, serialize it once.
    // Models are dropped after each chunk is serialized to limit memory use for large responses
    const bookIdsToLoad = [...new Set(booksToLoad.flat().map((b) => b.bookId))]
    const bookJsonMap = new Map()
    for (let i = 0; i < bookIdsToLoad.length; i += this.bookLoadChunkSize) {
      const libraryItemMap = await this.getLibraryItemsForBookIds(bookIdsToLoad.slice(i, i + this.bookLoadChunkSize))
      for (const [bookId, libraryItem] of libraryItemMap) {
        bookJsonMap.set(bookId, bookFormat === 'minified' ? libraryItem.toOldJSONMinified() : libraryItem.toOldJSONExpanded())
      }
    }

    const feedMap = new Map()
    if (include.includes('rssfeed') && entries.length) {
      const feeds = await this.sequelize.models.feed.findAll({
        where: {
          entityType: 'collection',
          entityId: entries.map((entry) => entry.collection.id)
        },
        order: [['createdAt', 'ASC']]
      })
      for (const feed of feeds) {
        if (!feedMap.has(feed.entityId)) feedMap.set(feed.entityId, feed)
      }
    }

    const collections = entries.map((entry, index) => {
      const loadedBooks = booksToLoad[index] // first bookLimit books of entry.books (all without bookLimit)
      // A book could have been removed after the collection books were loaded.
      // Leave out the removed books that were found so books, numBooks and libraryItemIds agree
      const books = entry.books.filter((b, i) => i >= loadedBooks.length || bookJsonMap.has(b.bookId))

      const collectionJson = entry.collection.toOldJSON()
      collectionJson.books = loadedBooks.filter((b) => bookJsonMap.has(b.bookId)).map((b) => bookJsonMap.get(b.bookId))
      collectionJson.numBooks = books.length

      const feed = feedMap.get(entry.collection.id)
      if (feed) {
        collectionJson.rssFeed = feed.toOldJSON()
      }
      if (include.includes('libraryitemids')) {
        collectionJson.libraryItemIds = books.map((b) => b.libraryItemId)
      }
      return collectionJson
    })

    return { collections, total }
  }

  /**
   * Load collections with lightweight book stubs in collection order.
   * Heavy book and library item columns (audioFiles, chapters, libraryFiles, etc.) are not loaded.
   * Book columns are only read when requested because they are stored after large columns
   * (reading tags requires reading the whole book row). Books without a library item are skipped.
   *
   * @param {string} [libraryId] - all libraries when omitted
   * @param {('tags'|'explicit'|'duration')[]} [bookAttributes] - book columns to load, unloaded columns are null/false/0 in stubs
   * @returns {Promise<CollectionWithBookStubs[]>}
   */
  static async getCollectionsWithBookStubs(libraryId, bookAttributes = []) {
    const collections = await this.findAll({
      where: libraryId ? { libraryId } : {},
      attributes: ['id', 'name', 'description', 'libraryId', 'createdAt', 'updatedAt']
    })
    if (!collections.length) return []

    const bookColumns = ['tags', 'explicit', 'duration'].filter((attr) => bookAttributes.includes(attr))
    // CROSS JOIN keeps SQLite from scanning the libraryItems table
    const rows = await this.sequelize.query(
      `SELECT cb.collectionId, cb.bookId, li.id AS libraryItemId${bookColumns.map((col) => `, b.${col}`).join('')}
      FROM collectionBooks cb
      CROSS JOIN collections c ON c.id = cb.collectionId
      CROSS JOIN libraryItems li ON li.mediaId = cb.bookId AND li.mediaType = 'book'
      ${bookColumns.length ? 'CROSS JOIN books b ON b.id = cb.bookId' : ''}
      ${libraryId ? 'WHERE c.libraryId = :libraryId' : ''}
      ORDER BY cb."order" ASC, cb.createdAt ASC`,
      {
        replacements: libraryId ? { libraryId } : {},
        type: QueryTypes.SELECT
      }
    )

    const booksByCollectionId = new Map(collections.map((c) => [c.id, []]))
    for (const row of rows) {
      let tags = row.tags ?? null
      if (typeof tags === 'string') {
        try {
          tags = JSON.parse(tags)
        } catch {
          tags = null
        }
      }
      booksByCollectionId.get(row.collectionId)?.push({
        bookId: row.bookId,
        libraryItemId: row.libraryItemId,
        tags,
        explicit: !!row.explicit,
        duration: row.duration || 0
      })
    }

    return collections.map((collection) => ({ collection, books: booksByCollectionId.get(collection.id) }))
  }

  /**
   * Filter collection books by user permissions and sort collections.
   * Collections with books where none are visible to the user are removed. Empty collections are kept.
   *
   * @param {import('./User')|null} user
   * @param {CollectionWithBookStubs[]} collectionsWithBooks
   * @param {{ sortBy?: string|null, sortDesc?: boolean, sortingIgnorePrefix?: boolean }} [options]
   * @returns {CollectionListEntry[]}
   */
  static filterAndSortCollectionList(user, collectionsWithBooks, { sortBy = null, sortDesc = false, sortingIgnorePrefix = false } = {}) {
    const entries = []
    for (const { collection, books } of collectionsWithBooks) {
      const visibleBooks = books.filter((b) => this.canUserAccessBook(user, b))
      // Users with restricted permissions will not see this collection
      if (!visibleBooks.length && books.length) continue

      const name = collection.name || ''
      entries.push({
        collection,
        books: visibleBooks,
        totalDuration: visibleBooks.reduce((total, b) => total + b.duration, 0),
        sortName: sortingIgnorePrefix ? getTitleIgnorePrefix(name) : name
      })
    }

    const byId = (a, b) => (a.collection.id < b.collection.id ? -1 : a.collection.id > b.collection.id ? 1 : 0)
    const byCreatedAt = (a, b) => a.collection.createdAt.valueOf() - b.collection.createdAt.valueOf() || byId(a, b)
    const byName = (a, b) => naturalCollator.compare(a.sortName, b.sortName) || byCreatedAt(a, b)
    const comparators = {
      name: byName,
      addedAt: byCreatedAt,
      lastUpdate: (a, b) => a.collection.updatedAt.valueOf() - b.collection.updatedAt.valueOf() || byId(a, b),
      numBooks: (a, b) => a.books.length - b.books.length || byName(a, b),
      totalDuration: (a, b) => a.totalDuration - b.totalDuration || byName(a, b)
    }
    const compare = comparators[sortBy] || byCreatedAt
    entries.sort(sortDesc ? (a, b) => compare(b, a) : compare)

    return entries
  }

  /**
   * Load library items with media (book, authors and series) for book ids.
   * Authors and series are loaded in separate queries to avoid the authors x series join fan-out.
   *
   * @param {string[]} bookIds
   * @returns {Promise<Map<string, import('./LibraryItem')>>} map of book id to library item with media
   */
  static async getLibraryItemsForBookIds(bookIds) {
    const libraryItemMap = new Map()
    if (!bookIds.length) return libraryItemMap

    const { book: bookModel, libraryItem: libraryItemModel, bookAuthor: bookAuthorModel, author: authorModel, bookSeries: bookSeriesModel, series: seriesModel } = this.sequelize.models
    const books = await bookModel.findAll({
      where: {
        id: bookIds
      },
      include: [
        {
          model: libraryItemModel,
          required: true
        },
        {
          model: bookAuthorModel,
          attributes: ['authorId', 'createdAt'],
          include: {
            model: authorModel,
            attributes: ['id', 'name']
          },
          order: [['createdAt', 'ASC']],
          separate: true
        },
        {
          model: bookSeriesModel,
          attributes: ['id', 'seriesId', 'sequence', 'createdAt'],
          include: {
            model: seriesModel,
            attributes: ['id', 'name', 'nameIgnorePrefix']
          },
          order: [['createdAt', 'ASC']],
          separate: true
        }
      ]
    })

    for (const book of books) {
      const libraryItem = book.libraryItem
      delete book.libraryItem

      book.series =
        book.bookSeries?.map((bs) => {
          const series = bs.series
          delete bs.series
          series.bookSeries = bs
          return series
        }) || []
      delete book.bookSeries

      book.authors = book.bookAuthors?.map((ba) => ba.author) || []
      delete book.bookAuthors

      libraryItem.media = book
      libraryItemMap.set(book.id, libraryItem)
    }
    return libraryItemMap
  }

  /**
   * Get collection with books expanded with library item, authors, and series.
   * Books without a library item are left out (same as collection lists).
   *
   * @param {string} collectionId
   * @returns {Promise<Collection>}
   */
  static async getExpandedById(collectionId) {
    const collection = await this.findByPk(collectionId, {
      include: [
        {
          model: this.sequelize.models.book,
          include: [
            {
              model: this.sequelize.models.libraryItem
            },
            {
              model: this.sequelize.models.author,
              through: {
                attributes: []
              }
            },
            {
              model: this.sequelize.models.series,
              through: {
                attributes: ['sequence']
              }
            }
          ]
        }
      ],
      order: [
        [this.sequelize.models.book, this.sequelize.models.collectionBook, 'order', 'ASC'],
        [this.sequelize.models.book, this.sequelize.models.collectionBook, 'createdAt', 'ASC']
      ]
    })
    if (collection?.books) {
      collection.books = collection.books.filter((book) => book.libraryItem)
    }
    return collection
  }

  /**
   * Remove all collections belonging to library
   * @param {string} libraryId
   * @returns {Promise<number>} number of collections destroyed
   */
  static async removeAllForLibrary(libraryId) {
    if (!libraryId) return 0
    return this.destroy({
      where: {
        libraryId
      }
    })
  }

  /**
   * Initialize model
   * @param {import('../Database').sequelize} sequelize
   */
  static init(sequelize) {
    super.init(
      {
        id: {
          type: DataTypes.UUID,
          defaultValue: DataTypes.UUIDV4,
          primaryKey: true
        },
        name: DataTypes.STRING,
        description: DataTypes.TEXT
      },
      {
        sequelize,
        modelName: 'collection'
      }
    )

    const { library } = sequelize.models

    library.hasMany(Collection)
    Collection.belongsTo(library)
  }

  /**
   * Get all books in collection expanded with library item
   * Books without a library item are left out (same as collection lists).
   *
   * @returns {Promise<import('./Book').BookExpandedWithLibraryItem[]>}
   */
  async getBooksExpandedWithLibraryItem() {
    const books = await this.getBooks({
      include: [
        {
          model: this.sequelize.models.libraryItem
        },
        {
          model: this.sequelize.models.author,
          through: {
            attributes: []
          }
        },
        {
          model: this.sequelize.models.series,
          through: {
            attributes: ['sequence']
          }
        }
      ],
      order: [Sequelize.literal('`collectionBook.order` ASC'), Sequelize.literal('`collectionBook.createdAt` ASC')]
    })
    return books.filter((book) => book.libraryItem)
  }

  /**
   * Get toOldJSONExpanded, items filtered for user permissions
   *
   * @param {import('./User')|null} user
   * @param {string[]} [include]
   * @async
   */
  async getOldJsonExpanded(user, include) {
    this.books = await this.getBooksExpandedWithLibraryItem()

    // Filter books using user permissions
    // TODO: Handle user permission restrictions on initial query
    if (user) {
      const books = this.books.filter((b) => Collection.canUserAccessBook(user, b))

      // Users with restricted permissions will not see this collection
      if (!books.length && this.books.length) {
        return null
      }

      this.books = books
    }

    const collectionExpanded = this.toOldJSONExpanded()

    if (include?.includes('rssfeed')) {
      const feeds = await this.getFeeds()
      if (feeds?.length) {
        collectionExpanded.rssFeed = feeds[0].toOldJSON()
      }
    }

    return collectionExpanded
  }

  /**
   *
   * @param {string[]} [libraryItemIds=[]]
   * @returns
   */
  toOldJSON(libraryItemIds = []) {
    return {
      id: this.id,
      libraryId: this.libraryId,
      name: this.name,
      description: this.description,
      books: [...libraryItemIds],
      lastUpdate: this.updatedAt.valueOf(),
      createdAt: this.createdAt.valueOf()
    }
  }

  toOldJSONExpanded() {
    if (!this.books) {
      throw new Error('Books are required to expand Collection')
    }

    const json = this.toOldJSON()
    json.books = this.books.map((book) => {
      const libraryItem = book.libraryItem
      delete book.libraryItem
      libraryItem.media = book
      return libraryItem.toOldJSONExpanded()
    })
    json.numBooks = json.books.length

    return json
  }
}

module.exports = Collection
