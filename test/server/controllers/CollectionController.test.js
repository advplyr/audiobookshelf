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

  describe('update', () => {
    const createRes = () => ({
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
    })

    for (const name of ['', '<b></b>']) {
      it(`rejects a name that is empty after sanitizing (${JSON.stringify(name)})`, async () => {
        const res = createRes()

        await CollectionController.update({ body: { name }, collection, user: { id: 'user-id' } }, res)

        expect(res.statusCode).to.equal(400)
        await collection.reload()
        expect(collection.name).to.equal('Test Collection')
      })
    }

    it('rejects a description that is not a string', async () => {
      const res = createRes()

      await CollectionController.update({ body: { description: 123 }, collection, user: { id: 'user-id' } }, res)

      expect(res.statusCode).to.equal(400)
      await collection.reload()
      expect(collection.description).to.equal(null)
    })

    it('updates name and clears description', async () => {
      await collection.update({ description: 'Old description' })
      sinon.stub(collection, 'getOldJsonExpanded').resolves(null)
      const res = createRes()

      await CollectionController.update({ body: { name: '<b>New Name</b>', description: null }, collection, user: { id: 'user-id' } }, res)

      expect(res.statusCode).to.equal(null)
      await collection.reload()
      expect(collection.name).to.equal('New Name')
      expect(collection.description).to.equal(null)
    })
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
})
