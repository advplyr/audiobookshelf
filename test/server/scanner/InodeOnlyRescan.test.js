const { expect } = require('chai')
const sinon = require('sinon')

const Logger = require('../../../server/Logger')
const Database = require('../../../server/Database')
const AudioFile = require('../../../server/objects/files/AudioFile')
const AudioFileScanner = require('../../../server/scanner/AudioFileScanner')
const BookScanner = require('../../../server/scanner/BookScanner')
const LibraryItemScanData = require('../../../server/scanner/LibraryItemScanData')

describe('Skip ffprobe re-scan on inode-only remount changes', () => {
  let prevServerSettings

  beforeEach(() => {
    prevServerSettings = global.ServerSettings
    sinon.stub(Database, 'serverSettings').value({ scannerFindCovers: false, storeMetadataWithItem: false, scannerParseSubtitle: false, scannerDisableWatcher: true })
    global.ServerSettings = {
      storeMetadataWithItem: false,
      scannerFindCovers: false,
      scannerParseSubtitle: false,
      scannerDisableWatcher: true
    }
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')
  })

  afterEach(() => {
    sinon.restore()
    global.ServerSettings = prevServerSettings
  })

  describe('LibraryItemScanData.isFileContentUnchanged', () => {
    const baseFile = {
      ino: '1001',
      metadata: {
        filename: 'book.m4b',
        ext: '.m4b',
        path: '/mnt/library/Author/Book/book.m4b',
        relPath: 'book.m4b',
        size: 52428800,
        mtimeMs: 1700000000000,
        ctimeMs: 1700000000000,
        birthtimeMs: 1700000000000
      }
    }

    it('returns true when path, size, and mtimeMs match despite inode and ctimeMs changing', () => {
      const remounted = {
        ino: '9999',
        metadata: {
          ...baseFile.metadata,
          ctimeMs: 1710000000000,
          birthtimeMs: 0
        }
      }
      expect(LibraryItemScanData.isFileContentUnchanged(baseFile, remounted)).to.be.true
    })

    it('returns false when size, mtimeMs, or path changes or stat values are zero', () => {
      expect(LibraryItemScanData.isFileContentUnchanged(baseFile, { ...baseFile, metadata: { ...baseFile.metadata, size: 52428801 } })).to.be.false
      expect(LibraryItemScanData.isFileContentUnchanged(baseFile, { ...baseFile, metadata: { ...baseFile.metadata, mtimeMs: 1700000001000 } })).to.be.false
      expect(LibraryItemScanData.isFileContentUnchanged(baseFile, { ...baseFile, metadata: { ...baseFile.metadata, path: '/mnt/library/Author/Book/renamed.m4b' } })).to.be.false
      expect(LibraryItemScanData.isFileContentUnchanged({ ...baseFile, metadata: { ...baseFile.metadata, size: 0 } }, { ...baseFile, metadata: { ...baseFile.metadata, size: 0 } })).to.be.false
      expect(LibraryItemScanData.isFileContentUnchanged({ ...baseFile, metadata: { ...baseFile.metadata, mtimeMs: 0 } }, { ...baseFile, metadata: { ...baseFile.metadata, mtimeMs: 0 } })).to.be.false
    })
  })

  describe('BookScanner.rescanExistingBookLibraryItem', () => {
    const makeScanFixtures = ({ newSize, newMtimeMs }) => {
      const oldLibFile = {
        ino: '1001',
        metadata: {
          filename: 'book.m4b',
          ext: '.m4b',
          path: '/mnt/library/Author/Book/book.m4b',
          relPath: 'book.m4b',
          size: 52428800,
          mtimeMs: 1700000000000,
          ctimeMs: 1700000000000,
          birthtimeMs: 1700000000000
        }
      }
      const newLibFile = {
        ino: '2002',
        metadata: {
          ...oldLibFile.metadata,
          size: newSize,
          mtimeMs: newMtimeMs,
          ctimeMs: 1710000000000
        }
      }

      const media = {
        id: 'book-1',
        title: 'Book',
        audioFiles: [
          {
            index: 1,
            ino: '1001',
            duration: 3600,
            metadata: { ...oldLibFile.metadata },
            metaTags: {},
            chapters: []
          }
        ],
        authors: [],
        series: [],
        ebookFile: null,
        coverPath: null,
        changed: sinon.spy(),
        save: sinon.stub().resolves()
      }

      const existingLibraryItem = {
        id: 'li-1',
        mediaType: 'book',
        relPath: 'Author/Book',
        path: '/mnt/library/Author/Book',
        isFile: false,
        isMissing: false,
        libraryFiles: [newLibFile],
        getMedia: sinon.stub().resolves(media),
        changed: sinon.spy(),
        save: sinon.stub().resolves()
      }

      const libraryItemData = new LibraryItemScanData({
        libraryFolderId: 'folder-1',
        libraryId: 'lib-1',
        mediaType: 'book',
        ino: '2000',
        path: '/mnt/library/Author/Book',
        relPath: 'Author/Book',
        libraryFiles: [newLibFile]
      })
      libraryItemData.libraryFilesModified = [{ old: oldLibFile, new: newLibFile }]

      const libraryScan = {
        addLog: sinon.spy(),
        seriesRemovedFromBooks: [],
        authorsRemovedFromBooks: [],
        authorsNumBooksChangedIds: new Set()
      }

      return { media, existingLibraryItem, libraryItemData, libraryScan, newLibFile }
    }

    it('skips ffprobe and syncs audioFile inode when only inode/ctime changed', async () => {
      const { media, existingLibraryItem, libraryItemData, libraryScan } = makeScanFixtures({
        newSize: 52428800,
        newMtimeMs: 1700000000000
      })

      const probeStub = sinon.stub(AudioFileScanner, 'executeMediaFileScans').resolves([])
      sinon.stub(AudioFileScanner, 'runSmartTrackOrder').callsFake((_relPath, files) => files)
      sinon.stub(BookScanner, 'getBookMetadataFromScanData').resolves({ title: 'Book', authors: [], series: [] })
      sinon.stub(BookScanner, 'saveMetadataFile').resolves()

      await BookScanner.rescanExistingBookLibraryItem(existingLibraryItem, libraryItemData, { audiobooksOnly: true, metadataPrecedence: ['folderStructure'] }, libraryScan)

      expect(probeStub.called).to.be.false
      expect(media.audioFiles[0].ino).to.equal('2002')
      expect(media.audioFiles[0].metadata.ctimeMs).to.equal(1710000000000)
      expect(media.audioFiles[0].duration).to.equal(3600)
      expect(media.save.calledOnce).to.be.true
    })

    it('runs ffprobe when file size or mtimeMs changed', async () => {
      const { media, existingLibraryItem, libraryItemData, libraryScan, newLibFile } = makeScanFixtures({
        newSize: 52429000,
        newMtimeMs: 1700000005000
      })

      const probedAudioFile = new AudioFile({
        index: 1,
        ino: '2002',
        duration: 3605,
        metadata: { ...newLibFile.metadata },
        metaTags: {},
            chapters: []
      })
      const probeStub = sinon.stub(AudioFileScanner, 'executeMediaFileScans').resolves([probedAudioFile])
      sinon.stub(AudioFileScanner, 'runSmartTrackOrder').callsFake((_relPath, files) => files)
      sinon.stub(BookScanner, 'getBookMetadataFromScanData').resolves({ title: 'Book', authors: [], series: [] })
      sinon.stub(BookScanner, 'saveMetadataFile').resolves()

      await BookScanner.rescanExistingBookLibraryItem(existingLibraryItem, libraryItemData, { audiobooksOnly: true, metadataPrecedence: ['folderStructure'] }, libraryScan)

      expect(probeStub.calledOnce).to.be.true
      expect(media.audioFiles[0].ino).to.equal('2002')
      expect(media.audioFiles[0].duration).to.equal(3605)
      expect(media.save.calledOnce).to.be.true
    })
  })
})
