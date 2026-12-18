const Path = require('path')
const os = require('os')
const fs = require('fs')
const chai = require('chai')
const expect = chai.expect
const sinon = require('sinon')
const Logger = require('../../../server/Logger')
const mediaFolderStructure = require('../../../server/utils/mediaFolderStructure')
const { filePathToPOSIX } = require('../../../server/utils/fileUtils')

const ROOT = '/audiobooks'

describe('mediaFolderStructure config change detection', () => {
  describe('getChangedConfigDirs', () => {
    const files = [
      { relDir: '', filePath: `${ROOT}/mediaFolderStructure.json`, mtimeMs: 100 },
      { relDir: 'Fantasy', filePath: `${ROOT}/Fantasy/mediaFolderStructure.json`, mtimeMs: 200 }
    ]

    it('reports every config as changed when nothing was saved before', () => {
      const { changedDirs, mtimes } = mediaFolderStructure.getChangedConfigDirs(ROOT, files, {})
      expect(changedDirs).to.have.members(['', 'Fantasy'])
      expect(mtimes).to.deep.equal({ [`${ROOT}/mediaFolderStructure.json`]: 100, [`${ROOT}/Fantasy/mediaFolderStructure.json`]: 200 })
    })

    it('reports nothing when mtimes are unchanged', () => {
      const previous = { [`${ROOT}/mediaFolderStructure.json`]: 100, [`${ROOT}/Fantasy/mediaFolderStructure.json`]: 200 }
      expect(mediaFolderStructure.getChangedConfigDirs(ROOT, files, previous).changedDirs).to.deep.equal([])
    })

    it('reports only the folder whose config was edited', () => {
      const previous = { [`${ROOT}/mediaFolderStructure.json`]: 100, [`${ROOT}/Fantasy/mediaFolderStructure.json`]: 150 }
      expect(mediaFolderStructure.getChangedConfigDirs(ROOT, files, previous).changedDirs).to.deep.equal(['Fantasy'])
    })

    it('reports deleted configs of this library folder only', () => {
      const previous = {
        [`${ROOT}/mediaFolderStructure.json`]: 100,
        [`${ROOT}/Fantasy/mediaFolderStructure.json`]: 200,
        [`${ROOT}/Sci Fi/Old/mediaFolderStructure.json`]: 300,
        [`${ROOT} 2/mediaFolderStructure.json`]: 400, // other library folder with a similar name
        '/other/mediaFolderStructure.json': 500
      }
      const { changedDirs, mtimes } = mediaFolderStructure.getChangedConfigDirs(ROOT, files, previous)
      expect(changedDirs).to.deep.equal(['Sci Fi/Old'])
      expect(Object.keys(mtimes)).to.have.length(2)
    })

    it('reports the root when the root config is deleted', () => {
      const previous = { [`${ROOT}/mediaFolderStructure.json`]: 100 }
      expect(mediaFolderStructure.getChangedConfigDirs(ROOT, [], previous).changedDirs).to.deep.equal([''])
    })

    it('does not report ignored paths (default config created by this scan)', () => {
      const { changedDirs, mtimes } = mediaFolderStructure.getChangedConfigDirs(ROOT, [files[0]], {}, [`${ROOT}/mediaFolderStructure.json`])
      expect(changedDirs).to.deep.equal([])
      expect(mtimes).to.have.property(`${ROOT}/mediaFolderStructure.json`, 100)
    })
  })

  describe('isAffectedByConfigChange', () => {
    it('matches items in or below a changed folder', () => {
      expect(mediaFolderStructure.isAffectedByConfigChange(['Fantasy'], 'Fantasy/Author/Book')).to.be.true
      expect(mediaFolderStructure.isAffectedByConfigChange(['Fantasy/Author/Book'], 'Fantasy/Author/Book')).to.be.true
      expect(mediaFolderStructure.isAffectedByConfigChange([''], 'Any/Book')).to.be.true
    })

    it('does not match other folders', () => {
      expect(mediaFolderStructure.isAffectedByConfigChange([], 'Fantasy/Book')).to.be.false
      expect(mediaFolderStructure.isAffectedByConfigChange(['Fantasy'], 'Fantasy 2/Book')).to.be.false
      expect(mediaFolderStructure.isAffectedByConfigChange(['Fantasy/Author'], 'Fantasy')).to.be.false
    })
  })

  describe('LibraryScanner.scanFolder', () => {
    const LibraryScanner = require('../../../server/scanner/LibraryScanner')
    let tmpDir
    let libraryFolderPath

    const makeLibraryScan = (previousMtimes) => ({
      library: { isBook: true, extraData: previousMtimes ? { mediaFolderStructureMtimes: previousMtimes } : {} },
      mediaFolderStructureMtimes: {},
      addLog: () => {}
    })
    const library = { mediaType: 'book', settings: { audiobooksOnly: false } }
    const folder = () => ({ id: 'folder1', libraryId: 'lib1', path: libraryFolderPath })
    const writeFile = (relPath, content = 'x') => {
      const fullPath = Path.join(libraryFolderPath, relPath)
      fs.mkdirSync(Path.dirname(fullPath), { recursive: true })
      fs.writeFileSync(fullPath, content)
    }
    const changedByRelPath = (items) => Object.fromEntries(items.map((i) => [i.relPath, i.folderStructureChanged]))

    beforeEach(() => {
      sinon.stub(Logger, 'info')
      sinon.stub(Logger, 'warn')
      sinon.stub(Logger, 'error')
      global.ServerSettings = { scannerParseSubtitle: false }
      tmpDir = fs.mkdtempSync(Path.join(os.tmpdir(), 'abs-mfs-changes-'))
      libraryFolderPath = filePathToPOSIX(tmpDir)
      writeFile('Fantasy/Author A/Book One/01.mp3')
      writeFile('Fantasy/Author A/Book Two/01.mp3')
      writeFile('Other/Author B/Book Three/01.mp3')
    })

    afterEach(() => {
      sinon.restore()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('does not flag items when only the default config was created by this scan', async () => {
      const libraryScan = makeLibraryScan({})
      const items = await LibraryScanner.scanFolder(library, folder(), libraryScan)
      expect(Object.values(changedByRelPath(items))).to.deep.equal([false, false, false])
      // The created default is remembered, so the next scan does not flag it either
      expect(Object.keys(libraryScan.mediaFolderStructureMtimes)).to.deep.equal([`${libraryFolderPath}/mediaFolderStructure.json`])

      const nextScan = makeLibraryScan(libraryScan.mediaFolderStructureMtimes)
      const nextItems = await LibraryScanner.scanFolder(library, folder(), nextScan)
      expect(Object.values(changedByRelPath(nextItems))).to.deep.equal([false, false, false])
    })

    it('flags only items below a new or edited config', async () => {
      const first = makeLibraryScan({})
      await LibraryScanner.scanFolder(library, folder(), first)

      writeFile('Fantasy/mediaFolderStructure.json', JSON.stringify({ patterns: ['**/{author}/{title}'] }))
      const second = makeLibraryScan(first.mediaFolderStructureMtimes)
      const items = await LibraryScanner.scanFolder(library, folder(), second)
      expect(changedByRelPath(items)).to.deep.equal({
        'Fantasy/Author A/Book One': true,
        'Fantasy/Author A/Book Two': true,
        'Other/Author B/Book Three': false
      })

      // Unchanged on the following scan
      const third = makeLibraryScan(second.mediaFolderStructureMtimes)
      const thirdItems = await LibraryScanner.scanFolder(library, folder(), third)
      expect(Object.values(changedByRelPath(thirdItems))).to.deep.equal([false, false, false])
    })

    it('flags items below a deleted config', async () => {
      writeFile('Other/mediaFolderStructure.json', JSON.stringify({ patterns: ['**/{author}/{title}'] }))
      const first = makeLibraryScan({})
      await LibraryScanner.scanFolder(library, folder(), first)

      fs.rmSync(Path.join(libraryFolderPath, 'Other/mediaFolderStructure.json'))
      const second = makeLibraryScan(first.mediaFolderStructureMtimes)
      const items = await LibraryScanner.scanFolder(library, folder(), second)
      expect(changedByRelPath(items)['Other/Author B/Book Three']).to.be.true
      expect(changedByRelPath(items)['Fantasy/Author A/Book One']).to.be.false
    })
  })
})
