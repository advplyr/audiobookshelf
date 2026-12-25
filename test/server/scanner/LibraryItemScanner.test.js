const { expect } = require('chai')
const sinon = require('sinon')
const LibraryItemScanner = require('../../../server/scanner/LibraryItemScanner')
const BookScanner = require('../../../server/scanner/BookScanner')
const PodcastScanner = require('../../../server/scanner/PodcastScanner')
const Library = require('../../../server/models/Library')
const { LogLevel } = require('../../../server/utils/constants')

describe('LibraryItemScanner automatic matching', () => {
  let library, item, data, scan, match

  beforeEach(() => {
    library = { provider: 'audible', settings: { autoMatchNewBooks: true } }
    data = { mediaType: 'book', libraryFiles: [{}] }
    item = { id: 'book-id', relPath: 'Example', media: {} }
    scan = { addLog: sinon.spy() }
    match = sinon.stub().resolves({ updated: true })
    sinon.stub(LibraryItemScanner, 'quickMatch').value(match)
    sinon.stub(BookScanner, 'scanNewBookLibraryItem').resolves(item)
  })

  afterEach(() => sinon.restore())

  it('defaults to off and ignores old settings with no flag', async () => {
    for (const settings of [Library.getDefaultLibrarySettingsForMediaType('book'), {}]) {
      await LibraryItemScanner.scanNewLibraryItem(data, { settings }, scan)
    }
    sinon.assert.notCalled(match)
  })

  it('awaits the configured provider before returning the new item for emission', async () => {
    match.callsFake(async (book) => {
      await require('node:timers/promises').setImmediate()
      book.media.title = 'Matched'
      return { updated: true }
    })
    const result = await LibraryItemScanner.scanNewLibraryItem(data, library, scan)
    sinon.assert.calledOnceWithExactly(match, item, { provider: 'audible', newItem: true })
    expect(result.media.title).to.equal('Matched')
  })

  it('also matches a book discovered by the folder watcher', async () => {
    sinon.stub(LibraryItemScanner, 'getLibraryItemScanData').resolves(data)
    sinon.stub(BookScanner, 'emitAuthorsNumBooksUpdated').resolves()
    await LibraryItemScanner.scanPotentialNewLibraryItem('/book', library, {}, false)
    sinon.assert.calledOnceWithExactly(match, item, { provider: 'audible', newItem: true })
  })

  it('does not match failed imports, podcasts or rescans', async () => {
    BookScanner.scanNewBookLibraryItem.resolves(null)
    sinon.stub(PodcastScanner, 'scanNewPodcastLibraryItem').resolves(item)
    sinon.stub(BookScanner, 'rescanExistingBookLibraryItem').resolves()
    await LibraryItemScanner.scanNewLibraryItem(data, library, scan)
    await LibraryItemScanner.scanNewLibraryItem({ mediaType: 'podcast' }, library, scan)
    await LibraryItemScanner.rescanLibraryItemMedia(data, data, library.settings, scan)
    sinon.assert.notCalled(match)
  })

  for (const id of ['Asin', 'Isbn']) {
    it(`respects the ${id} skip setting only when enabled`, async () => {
      item.media[id.toLowerCase()] = '123'
      library.settings['skipMatchingMediaWith' + id] = true
      await LibraryItemScanner.scanNewLibraryItem(data, library, scan)
      sinon.assert.notCalled(match)
      library.settings['skipMatchingMediaWith' + id] = false
      await LibraryItemScanner.scanNewLibraryItem(data, library, scan)
      sinon.assert.calledOnce(match)
    })
  }

  it('preserves the imported item and logs failed or empty searches', async () => {
    match.onFirstCall().rejects(new Error('offline'))
    match.onSecondCall().resolves({ warning: 'no match' })
    for (const message of ['offline', 'no match']) {
      expect(await LibraryItemScanner.scanNewLibraryItem(data, library, scan)).to.equal(item)
      sinon.assert.calledWith(scan.addLog, LogLevel.WARN, sinon.match(message))
    }
  })
})
