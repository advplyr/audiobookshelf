const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const CollectionController = require('../../../server/controllers/CollectionController')

describe('CollectionController', () => {
  /** @type {import('../../../server/models/Collection')} */
  let collection
  /** @type {import('../../../server/models/LibraryItem')} */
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

    const library = await Database.libraryModel.create({ name: 'Test Library', mediaType: 'book' })
    const libraryFolder = await Database.libraryFolderModel.create({ path: '/test-lib', libraryId: library.id })
    const book = await Database.bookModel.create({ title: 'Test Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    libraryItem = await Database.libraryItemModel.create({
      path: '/test-lib/book',
      isFile: false,
      libraryFiles: [],
      mediaId: book.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })
    collection = await Database.collectionModel.create({ name: 'Test Collection', libraryId: library.id })
    await Database.collectionBookModel.create({ collectionId: collection.id, bookId: book.id, order: 1 })
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  it('does not throw when the collectionBook link already exists', async () => {
    sinon.stub(collection, 'getCollectionBooks').resolves([])

    const res = {
      statusCode: null,
      body: null,
      status(code) {
        this.statusCode = code
        return this
      },
      send(body) {
        this.body = body
        return this
      },
      json(body) {
        this.body = body
        return this
      }
    }

    await CollectionController.addBook({ body: { id: libraryItem.id }, collection, user: { id: 'user-id' } }, res)

    expect(res.statusCode).to.equal(400)
    expect(res.body).to.equal('Book already in collection')
    const links = await Database.collectionBookModel.findAll({ where: { collectionId: collection.id, bookId: libraryItem.mediaId } })
    expect(links).to.have.lengthOf(1)
  })

  it('does not throw when a batch includes a book already in the collection', async () => {
    const book = await Database.bookModel.create({ title: 'Second Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    const secondItem = await Database.libraryItemModel.create({
      path: '/test-lib/book-2',
      isFile: false,
      libraryFiles: [],
      mediaId: book.id,
      mediaType: 'book',
      libraryId: libraryItem.libraryId,
      libraryFolderId: libraryItem.libraryFolderId
    })
    sinon.stub(collection, 'getCollectionBooks').resolves([])
    sinon.stub(collection, 'getOldJsonExpanded').resolves(null)

    const res = {
      statusCode: null,
      body: null,
      status(code) {
        this.statusCode = code
        return this
      },
      send(body) {
        this.body = body
        return this
      },
      json(body) {
        this.body = body
        return this
      }
    }

    await CollectionController.addBatch({ body: { books: [libraryItem.id, secondItem.id] }, collection, user: { id: 'user-id' } }, res)

    const existingLinks = await Database.collectionBookModel.findAll({ where: { collectionId: collection.id, bookId: libraryItem.mediaId } })
    expect(existingLinks).to.have.lengthOf(1)
    const newLinks = await Database.collectionBookModel.findAll({ where: { collectionId: collection.id, bookId: secondItem.mediaId } })
    expect(newLinks).to.have.lengthOf(1)
  })

  it('adds new books to the end when addToTop is missing', async () => {
    const secondBook = await Database.bookModel.create({ title: 'Second Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    const secondItem = await Database.libraryItemModel.create({
      path: '/test-lib/book-2',
      isFile: false,
      libraryFiles: [],
      mediaId: secondBook.id,
      mediaType: 'book',
      libraryId: libraryItem.libraryId,
      libraryFolderId: libraryItem.libraryFolderId
    })
    sinon.stub(collection, 'getOldJsonExpanded').resolves(null)

    const res = {
      statusCode: null,
      body: null,
      status(code) {
        this.statusCode = code
        return this
      },
      send(body) {
        this.body = body
        return this
      },
      json(body) {
        this.body = body
        return this
      }
    }

    await CollectionController.addBatch({
      body: { books: [secondItem.id] },
      collection,
      user: { id: 'user-id' }
    }, res)

    const existingLink = await Database.collectionBookModel.findOne({
      where: { collectionId: collection.id, bookId: libraryItem.mediaId }
    })
    const newLink = await Database.collectionBookModel.findOne({
      where: { collectionId: collection.id, bookId: secondBook.id }
    })
    expect(existingLink.order).to.equal(1)
    expect(newLink.order).to.equal(2)
  })

  it('adds new books to the top with contiguous orders based on actual additions', async () => {
    const secondBook = await Database.bookModel.create({ title: 'Second Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    const secondItem = await Database.libraryItemModel.create({
      path: '/test-lib/book-2',
      isFile: false,
      libraryFiles: [],
      mediaId: secondBook.id,
      mediaType: 'book',
      libraryId: libraryItem.libraryId,
      libraryFolderId: libraryItem.libraryFolderId
    })
    const thirdBook = await Database.bookModel.create({ title: 'Third Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    const thirdItem = await Database.libraryItemModel.create({
      path: '/test-lib/book-3',
      isFile: false,
      libraryFiles: [],
      mediaId: thirdBook.id,
      mediaType: 'book',
      libraryId: libraryItem.libraryId,
      libraryFolderId: libraryItem.libraryFolderId
    })
    sinon.stub(collection, 'getOldJsonExpanded').resolves(null)

    const res = {
      statusCode: null,
      body: null,
      status(code) {
        this.statusCode = code
        return this
      },
      send(body) {
        this.body = body
        return this
      },
      json(body) {
        this.body = body
        return this
      }
    }

    await CollectionController.addBatch({
      body: { books: [libraryItem.id, secondItem.id, thirdItem.id], addToTop: true },
      collection,
      user: { id: 'user-id' }
    }, res)

    const links = await Database.collectionBookModel.findAll({
      where: { collectionId: collection.id },
      order: [['order', 'ASC']]
    })
    expect(links.map((link) => link.bookId)).to.deep.equal([secondBook.id, thirdBook.id, libraryItem.mediaId])
    expect(links.map((link) => link.order)).to.deep.equal([1, 2, 3])
  })
})
