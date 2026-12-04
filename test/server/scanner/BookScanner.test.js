const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const BookScanner = require('../../../server/scanner/BookScanner')
const LibraryScan = require('../../../server/scanner/LibraryScan')
const AudioFileScanner = require('../../../server/scanner/AudioFileScanner')
const AudioFile = require('../../../server/objects/files/AudioFile')
const os = require('os')
const Path = require('path')

describe('BookScanner.rescanExistingBookLibraryItem', () => {
  /** @type {import('../../../server/models/Library')} */
  let library
  /** @type {import('../../../server/models/LibraryItem')} */
  let libraryItem
  /** @type {import('../../../server/models/Book')} */
  let book
  /** @type {LibraryScan} */
  let libraryScan

  const librarySettings = { audiobooksOnly: true }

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
    book = await Database.bookModel.create({ title: 'Test Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [], coverPath: '/cover.jpg' })
    libraryItem = await Database.libraryItemModel.create({
      libraryFiles: [],
      mediaId: book.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })
    libraryItem.isMissing = true
    libraryItem.isFile = true
    // Stale associations: the rows exist in the database, but this scan's loaded book does not see them
    sinon.stub(libraryItem, 'getMedia').callsFake(async () => {
      book.authors = []
      book.series = []
      book.audioFiles = []
      book.coverPath = '/cover.jpg'
      return book
    })

    libraryScan = new LibraryScan()
    libraryScan.library = library
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  function scanData() {
    return {
      hasAudioFileChanges: false,
      audioLibraryFiles: [],
      imageLibraryFiles: [],
      imageLibraryFilesRemoved: [],
      imageLibraryFilesModified: [],
      ebookLibraryFiles: [],
      ebookLibraryFilesModified: [],
      libraryId: library.id
    }
  }

  it('does not throw when the bookSeries link already exists', async () => {
    const series = await Database.seriesModel.create({ name: 'Crescent City', libraryId: library.id })
    await Database.bookSeriesModel.create({ bookId: book.id, seriesId: series.id, sequence: '3' })
    sinon.stub(BookScanner, 'getBookMetadataFromScanData').resolves({
      title: 'Test Book',
      authors: [],
      series: [{ name: 'Crescent City', sequence: '3' }]
    })

    const result = await BookScanner.rescanExistingBookLibraryItem(libraryItem, scanData(), librarySettings, libraryScan)

    expect(result.wasUpdated).to.be.true
    const links = await Database.bookSeriesModel.findAll({ where: { bookId: book.id, seriesId: series.id } })
    expect(links).to.have.lengthOf(1)
  })

  it('reuses an existing series when create hits the name unique constraint', async () => {
    const series = await Database.seriesModel.create({ name: 'Crescent City', libraryId: library.id })
    sinon.stub(Database, 'getSeriesIdByName').resolves(null)
    sinon.stub(BookScanner, 'getBookMetadataFromScanData').resolves({
      title: 'Test Book',
      authors: [],
      series: [{ name: 'Crescent City', sequence: '3' }]
    })

    await BookScanner.rescanExistingBookLibraryItem(libraryItem, scanData(), librarySettings, libraryScan)

    const seriesRows = await Database.seriesModel.findAll({ where: { libraryId: library.id, name: 'Crescent City' } })
    expect(seriesRows).to.have.lengthOf(1)
    const links = await Database.bookSeriesModel.findAll({ where: { bookId: book.id, seriesId: series.id } })
    expect(links).to.have.lengthOf(1)
  })

  it('does not throw when the bookAuthor link already exists', async () => {
    const author = await Database.authorModel.create({ name: 'Sarah Maas', libraryId: library.id })
    await Database.bookAuthorModel.create({ bookId: book.id, authorId: author.id })
    sinon.stub(BookScanner, 'getBookMetadataFromScanData').resolves({
      title: 'Test Book',
      authors: ['Sarah Maas'],
      series: []
    })

    await BookScanner.rescanExistingBookLibraryItem(libraryItem, scanData(), librarySettings, libraryScan)

    const links = await Database.bookAuthorModel.findAll({ where: { bookId: book.id, authorId: author.id } })
    expect(links).to.have.lengthOf(1)
  })
})

describe('BookScanner.rescanExistingBookLibraryItem - forceRescan', () => {
  /** @type {import('../../../server/models/Library')} */
  let library
  /** @type {import('../../../server/models/LibraryItem')} */
  let libraryItem
  /** @type {import('../../../server/models/Book')} */
  let book
  /** @type {LibraryScan} */
  let libraryScan

  const librarySettings = { audiobooksOnly: true }
  const audioFileLibraryFile = { ino: '123', metadata: { path: '/test/book.m4b', relPath: 'book.m4b', ext: '.m4b' } }

  beforeEach(async () => {
    global.ServerSettings = { metadataFileFormat: 'json' }
    global.MetadataPath = Path.join(os.tmpdir(), 'abs-test-metadata-' + Date.now())
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')
    sinon.stub(BookScanner, 'getBookMetadataFromScanData').resolves({ title: 'Test Book', authors: [], series: [] })

    library = await Database.libraryModel.create({ name: 'Test Library', mediaType: 'book' })
    const libraryFolder = await Database.libraryFolderModel.create({ path: '/test', libraryId: library.id })

    // Book already has one audio file with stale/incorrect chapter data cached from an
    // earlier scan - the file on disk hasn't changed since (mtime/size/ino identical),
    // which is why normal change-detection never re-probes it. This is the exact
    // real-world scenario behind audiobookshelf#5783.
    const staleAudioFile = new AudioFile({
      ino: '123',
      metadata: { path: '/test/book.m4b', relPath: 'book.m4b', ext: '.m4b' },
      duration: 100,
      chapters: [{ id: 0, start: 0, end: 50, title: 'Stale Chapter' }]
    })
    book = await Database.bookModel.create({ title: 'Test Book', audioFiles: [staleAudioFile.toJSON()], tags: [], narrators: [], genres: [], chapters: [], coverPath: '/cover.jpg' })
    libraryItem = await Database.libraryItemModel.create({
      libraryFiles: [],
      mediaId: book.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })
    libraryItem.isMissing = false
    libraryItem.isFile = false
    sinon.stub(libraryItem, 'getMedia').callsFake(async () => {
      book.authors = []
      book.series = []
      book.coverPath = '/cover.jpg'
      return book
    })

    libraryScan = new LibraryScan()
    libraryScan.library = library
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  // Nothing looks modified by mtime/size/ino (the real scenario for a file that hasn't
  // changed on disk) - audioLibraryFiles.length matches media.audioFiles.length and
  // hasAudioFileChanges is false, so hasMediaChanges is only true if forceRescan is.
  function unchangedScanData() {
    return {
      hasAudioFileChanges: false,
      audioLibraryFiles: [audioFileLibraryFile],
      audioLibraryFilesModified: [],
      audioLibraryFilesAdded: [],
      checkAudioFileRemoved: () => false,
      imageLibraryFiles: [],
      imageLibraryFilesRemoved: [],
      imageLibraryFilesModified: [],
      ebookLibraryFiles: [],
      ebookLibraryFilesModified: [],
      libraryId: library.id
    }
  }

  it('does not re-probe audio files when nothing looks modified and forceRescan is not set', async () => {
    const executeMediaFileScansStub = sinon.stub(AudioFileScanner, 'executeMediaFileScans').resolves([])

    const result = await BookScanner.rescanExistingBookLibraryItem(libraryItem, unchangedScanData(), librarySettings, libraryScan)

    expect(executeMediaFileScansStub.called).to.be.false
    expect(result.wasUpdated).to.be.false
    const freshBook = await Database.bookModel.findByPk(book.id)
    expect(freshBook.audioFiles[0].chapters[0].title).to.equal('Stale Chapter')
  })

  it('re-probes every existing audio file when forceRescan is true, even though nothing looks modified', async () => {
    const freshAudioFile = new AudioFile({
      ino: '123',
      metadata: { path: '/test/book.m4b', relPath: 'book.m4b', ext: '.m4b' },
      duration: 100,
      chapters: [{ id: 0, start: 0, end: 50, title: 'Fresh Chapter' }]
    })
    const executeMediaFileScansStub = sinon.stub(AudioFileScanner, 'executeMediaFileScans').resolves([freshAudioFile])

    const result = await BookScanner.rescanExistingBookLibraryItem(libraryItem, unchangedScanData(), librarySettings, libraryScan, true)

    expect(executeMediaFileScansStub.calledOnce).to.be.true
    expect(executeMediaFileScansStub.firstCall.args[2]).to.deep.equal([audioFileLibraryFile])
    expect(result.wasUpdated).to.be.true
    const freshBook = await Database.bookModel.findByPk(book.id)
    expect(freshBook.audioFiles[0].chapters[0].title).to.equal('Fresh Chapter')
  })
})
