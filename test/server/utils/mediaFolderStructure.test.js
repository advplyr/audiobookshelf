const Path = require('path')
const os = require('os')
const fs = require('fs')
const chai = require('chai')
const expect = chai.expect
const sinon = require('sinon')
const Logger = require('../../../server/Logger')
const mediaFolderStructure = require('../../../server/utils/mediaFolderStructure')
const scanUtils = require('../../../server/utils/scandir')

const SERIES_PATTERNS = ['**/{series}/{sequence} - {title} ({year}) - {author}', '**/{title} ({year}) - {author}']

function compile(patterns) {
  return patterns.map((p) => mediaFolderStructure.compilePattern(p))
}

function writeConfig(dir, patterns, filename = mediaFolderStructure.CONFIG_FILENAME) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(Path.join(dir, filename), JSON.stringify({ version: 1, patterns }))
}

describe('mediaFolderStructure', () => {
  beforeEach(() => {
    global.ServerSettings = { scannerParseSubtitle: false }
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')
  })

  afterEach(() => {
    sinon.restore()
  })

  describe('compilePattern', () => {
    it('accepts valid patterns with optional leading and trailing slash', () => {
      expect(() => mediaFolderStructure.compilePattern('**/{author}/{series}/{title}/')).to.not.throw()
      expect(() => mediaFolderStructure.compilePattern('/{title} ({year}) - {author}')).to.not.throw()
      expect(() => mediaFolderStructure.compilePattern('*/{ignore} - {title} - {ignore}')).to.not.throw()
      expect(() => mediaFolderStructure.compilePattern('{seq} - {title}')).to.not.throw()
    })

    it('rejects invalid patterns', () => {
      expect(() => mediaFolderStructure.compilePattern('')).to.throw()
      expect(() => mediaFolderStructure.compilePattern('{author}/{series}')).to.throw(/\{title\}/)
      expect(() => mediaFolderStructure.compilePattern('{title}/{title}')).to.throw(/\{title\}/)
      expect(() => mediaFolderStructure.compilePattern('{author}/{author} - {title}')).to.throw(/more than once/)
      expect(() => mediaFolderStructure.compilePattern('{unknown}/{title}')).to.throw(/Unknown tag/)
      expect(() => mediaFolderStructure.compilePattern('{series}/{seq - {title}')).to.throw()
      expect(() => mediaFolderStructure.compilePattern('{title}/**')).to.throw()
      expect(() => mediaFolderStructure.compilePattern('a**b/{title}')).to.throw()
      expect(() => mediaFolderStructure.compilePattern('{author}//{title}')).to.throw()
    })
  })

  describe('matchPatterns', () => {
    const patterns = compile(SERIES_PATTERNS)

    it('matches a book in a series folder', () => {
      const result = mediaFolderStructure.matchPatterns(patterns, '1% Lifesteal/2 - 1% Lifesteal, Volume 2 (2025) - Robert Blaise')
      expect(result.pattern.source).to.equal(SERIES_PATTERNS[0])
      expect(result.captures).to.deep.equal({
        series: '1% Lifesteal',
        sequence: '2',
        title: '1% Lifesteal, Volume 2',
        year: '2025',
        author: 'Robert Blaise'
      })
    })

    it('matches a standalone book with the second pattern', () => {
      const result = mediaFolderStructure.matchPatterns(patterns, 'A Woman of the World (2020) - Rebecca Gilman')
      expect(result.pattern.source).to.equal(SERIES_PATTERNS[1])
      expect(result.captures).to.deep.equal({ title: 'A Woman of the World', year: '2020', author: 'Rebecca Gilman' })
    })

    it('"**" allows any number of folders above', () => {
      const result = mediaFolderStructure.matchPatterns(patterns, 'extra/folders/Adam Binder/1 - White Trash Warlock (2020) - David R. Slayton')
      expect(result.captures.series).to.equal('Adam Binder')
      expect(result.captures.title).to.equal('White Trash Warlock')
    })

    it('handles titles containing parentheses and dashes', () => {
      const result = mediaFolderStructure.matchPatterns(patterns, 'Series/3 - Title (Part One) - The Return (2019) - Some Author')
      expect(result.captures.title).to.equal('Title (Part One) - The Return')
      expect(result.captures.author).to.equal('Some Author')
    })

    it('matches literal text case-insensitively and tolerates extra spaces', () => {
      const p = compile(['**/{author}/{series}/{sequence} - {title} - {ignore}'])
      const result = mediaFolderStructure.matchPatterns(p, 'Brandon Sanderson/Cosmere/03.5 -  The Eleventh Metal - Normal Audio')
      expect(result.captures).to.deep.equal({ author: 'Brandon Sanderson', series: 'Cosmere', sequence: '03.5', title: 'The Eleventh Metal' })

      const p2 = compile(['{title} BY {author}'])
      expect(mediaFolderStructure.matchPatterns(p2, 'Dune by Frank Herbert').captures).to.deep.equal({ title: 'Dune', author: 'Frank Herbert' })
    })

    it('"*" skips exactly one folder', () => {
      const p = compile(['*/{author}/{title}'])
      expect(mediaFolderStructure.matchPatterns(p, '0) Audiobooks/Author/Title').captures).to.deep.equal({ author: 'Author', title: 'Title' })
      expect(mediaFolderStructure.matchPatterns(p, 'Author/Title')).to.be.null
    })

    it('returns null when nothing matches', () => {
      expect(mediaFolderStructure.matchPatterns(patterns, 'Just A Title')).to.be.null
      expect(mediaFolderStructure.matchPatterns(patterns, 'Series/Not numbered - Title - Author')).to.be.null
    })

    it('year and asin tags only match their own kind of text', () => {
      const p = compile(['{title} [{asin}]', '{title} ({year})'])
      expect(mediaFolderStructure.matchPatterns(p, 'Book (20xx)')).to.be.null
      expect(mediaFolderStructure.matchPatterns(p, 'Book [b0015t963c]')).to.be.null
      expect(mediaFolderStructure.matchPatterns(p, 'Book [B0015T963C]').captures).to.deep.equal({ title: 'Book', asin: 'B0015T963C' })
    })
  })

  describe('getBookDataFromDir with structure captures', () => {
    it('builds book data from captures', () => {
      const captures = mediaFolderStructure.matchPatterns(compile(SERIES_PATTERNS), '1% Lifesteal/03 - 1% Lifesteal, Volume 3 (2025) - Robert Blaise, Jane Doe').captures
      expect(scanUtils.getBookDataFromDir('ignored', false, captures)).to.deep.equal({
        title: '1% Lifesteal, Volume 3',
        subtitle: null,
        asin: null,
        authors: ['Robert Blaise', 'Jane Doe'],
        narrators: [],
        seriesName: '1% Lifesteal',
        seriesSequence: '3',
        publishedYear: '2025'
      })
    })

    it('still extracts ASIN and narrator markers from the title', () => {
      const captures = mediaFolderStructure.matchPatterns(compile(['{title} ({year}) - {author}']), 'Dune [B0015T963C] {Scott Brick} (1965) - Frank Herbert').captures
      const data = scanUtils.getBookDataFromDir('ignored', false, captures)
      expect(data.title).to.equal('Dune')
      expect(data.asin).to.equal('B0015T963C')
      expect(data.narrators).to.deep.equal(['Scott Brick'])
      expect(data.publishedYear).to.equal('1965')
    })

    it('the default config gives the same result as the built-in parsing', () => {
      const defaultPatterns = compile(mediaFolderStructure.DEFAULT_CONFIG.patterns)
      const relPaths = [
        'Title',
        'Author/Title',
        'Author/Series/Title',
        'Root/Deeper/Author/Series/Title',
        'Author1 & Author2/Series/Book 2 - Title - Subtitle',
        'Author/Series/Vol. 3 Title Here - Subtitle',
        'Author/Series/1980 - Book 2 - Title',
        'Author/Series/0.5 - Book Title',
        'Author/Series/101 Dalmations',
        'Author/(1999) - Title - Subtitle',
        'Author/Title [B0015T963C] {Narrator One, Narrator Two}',
        'Author/Series/6. Title {Narrator} [B0015T963C]',
        '0) Audiobooks/Adam Binder/1 - White Trash Warlock (2020) - David R. Slayton',
        'Think and Grow Rich (1937) - Napoleon Hill'
      ]
      for (const parseSubtitle of [false, true]) {
        for (const relPath of relPaths) {
          const match = mediaFolderStructure.matchPatterns(defaultPatterns, relPath)
          expect(match, relPath).to.not.be.null
          const fromPattern = scanUtils.getBookDataFromDir(relPath, parseSubtitle, match.captures)
          const builtIn = scanUtils.getBookDataFromDir(relPath, parseSubtitle)
          expect(fromPattern, `${relPath} (parseSubtitle=${parseSubtitle})`).to.deep.equal(builtIn)
        }
      }
    })

    it('turns "꞉" in pattern values back into ":", the built-in parsing keeps it', () => {
      const relPath = 'Mistborn꞉ Saga/03 - The Hero of Ages꞉ Mistborn Book Three (2008) - Brandon Sanderson꞉ Author'
      const captures = mediaFolderStructure.matchPatterns(compile(SERIES_PATTERNS), relPath).captures
      const data = scanUtils.getBookDataFromDir(relPath, false, captures)
      expect(data).to.include({ title: 'The Hero of Ages: Mistborn Book Three', seriesName: 'Mistborn: Saga', seriesSequence: '3', publishedYear: '2008' })
      expect(data.authors).to.deep.equal(['Brandon Sanderson: Author'])

      expect(scanUtils.getBookDataFromDir('Author/The Hero of Ages꞉ Mistborn Book Three').title).to.equal('The Hero of Ages꞉ Mistborn Book Three')
      expect(scanUtils.restoreColons('Volume 1꞉ Part 1꞉ The Borgias')).to.equal('Volume 1: Part 1: The Borgias')
    })
  })

  describe('resolveFolderStructure and getDataFromMediaDir', () => {
    let tmpDir
    let libraryFolder

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(Path.join(os.tmpdir(), 'abs-mfs-'))
      libraryFolder = tmpDir.split(Path.sep).join('/')
    })

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('uses the built-in parsing when no config file exists', async () => {
      const log = sinon.spy()
      expect(await mediaFolderStructure.resolveFolderStructure(libraryFolder, 'Author/Series/Title', { log })).to.be.null
      expect(log.called).to.be.false

      const data = await scanUtils.getDataFromMediaDir('book', libraryFolder, 'Author/Series/Title')
      expect(data.mediaMetadata.authors).to.deep.equal(['Author'])
      expect(data.mediaMetadata.seriesName).to.equal('Series')
      expect(data.path).to.equal(`${libraryFolder}/Author/Series/Title`)
    })

    it('finds the config file case-insensitively in a subfolder', async () => {
      writeConfig(Path.join(tmpDir, '0) Audiobooks'), SERIES_PATTERNS, 'MEDIAFOLDERSTRUCTURE.JSON')
      const data = await scanUtils.getDataFromMediaDir('book', libraryFolder, '0) Audiobooks/Adam Binder/1 - White Trash Warlock (2020) - David R. Slayton')
      expect(data.mediaMetadata).to.include({ title: 'White Trash Warlock', seriesName: 'Adam Binder', seriesSequence: '1', publishedYear: '2020' })
      expect(data.mediaMetadata.authors).to.deep.equal(['David R. Slayton'])
    })

    it('falls back to a parent config, matching the path from the parent folder', async () => {
      writeConfig(tmpDir, ['**/{author}/{series}/{title}', '**/{author}/{title}', '**/{title}'])
      writeConfig(Path.join(tmpDir, '0) Audiobooks'), SERIES_PATTERNS)

      // Matches the subfolder config
      let result = await mediaFolderStructure.resolveFolderStructure(libraryFolder, '0) Audiobooks/A Woman of the World (2020) - Rebecca Gilman')
      expect(result.configFilePath).to.equal(`${libraryFolder}/0) Audiobooks/${mediaFolderStructure.CONFIG_FILENAME}`)
      expect(result.captures.author).to.equal('Rebecca Gilman')

      // No subfolder pattern matches, the root config sees "0) Audiobooks/Some Author/Some Title"
      result = await mediaFolderStructure.resolveFolderStructure(libraryFolder, '0) Audiobooks/Some Author/Some Title')
      expect(result.configFilePath).to.equal(`${libraryFolder}/${mediaFolderStructure.CONFIG_FILENAME}`)
      expect(result.captures).to.deep.equal({ author: '0) Audiobooks', series: 'Some Author', title: 'Some Title' })
    })

    it('logs and uses built-in parsing when no pattern matches at any level', async () => {
      writeConfig(Path.join(tmpDir, 'Sub'), ['{title} ({year}) - {author}'])
      const log = sinon.spy()
      const result = await mediaFolderStructure.resolveFolderStructure(libraryFolder, 'Sub/Author/Title', { log })
      expect(result).to.be.null
      expect(log.calledOnce).to.be.true
      expect(log.firstCall.args[0]).to.equal('info')
      expect(log.firstCall.args[1]).to.include('Sub/Author/Title')
    })

    it('ignores a config file inside the book folder itself', async () => {
      writeConfig(Path.join(tmpDir, 'Author', 'Title'), ['{title}'])
      const log = sinon.spy()
      expect(await mediaFolderStructure.resolveFolderStructure(libraryFolder, 'Author/Title', { log })).to.be.null
      expect(log.called).to.be.false
    })

    it('skips an invalid config file and continues with the parent', async () => {
      writeConfig(tmpDir, ['**/{title} ({year}) - {author}'])
      fs.mkdirSync(Path.join(tmpDir, 'Sub'))
      fs.writeFileSync(Path.join(tmpDir, 'Sub', mediaFolderStructure.CONFIG_FILENAME), '{ not json')
      const log = sinon.spy()
      const result = await mediaFolderStructure.resolveFolderStructure(libraryFolder, 'Sub/Dune (1965) - Frank Herbert', { log })
      expect(result.captures).to.deep.equal({ title: 'Dune', year: '1965', author: 'Frank Herbert' })
      expect(log.calledWith('error')).to.be.true
    })

    it('reads each config file once when a cache is shared', async () => {
      writeConfig(tmpDir, SERIES_PATTERNS)
      const cache = new Map()
      await mediaFolderStructure.resolveFolderStructure(libraryFolder, 'Dune (1965) - Frank Herbert', { cache })
      fs.writeFileSync(Path.join(tmpDir, mediaFolderStructure.CONFIG_FILENAME), '{ not json')
      const result = await mediaFolderStructure.resolveFolderStructure(libraryFolder, 'Emma (1815) - Jane Austen', { cache })
      expect(result.captures.author).to.equal('Jane Austen')
    })
  })

  describe('ensureDefaultConfig', () => {
    let tmpDir

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(Path.join(os.tmpdir(), 'abs-mfs-'))
    })

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('creates the default config when missing and leaves an existing one alone', async () => {
      const folder = tmpDir.split(Path.sep).join('/')
      expect(await mediaFolderStructure.ensureDefaultConfig(folder)).to.equal('created')
      const content = JSON.parse(fs.readFileSync(Path.join(tmpDir, mediaFolderStructure.CONFIG_FILENAME), 'utf8'))
      expect(content).to.deep.equal(mediaFolderStructure.DEFAULT_CONFIG)
      expect(await mediaFolderStructure.ensureDefaultConfig(folder)).to.equal('exists')
    })

    it('detects an existing config with different filename case', async () => {
      fs.writeFileSync(Path.join(tmpDir, 'MediaFolderStructure.JSON'), '{}')
      expect(await mediaFolderStructure.ensureDefaultConfig(tmpDir.split(Path.sep).join('/'))).to.equal('exists')
    })

    it('returns failed when the folder cannot be written', async () => {
      const missingFolder = Path.join(tmpDir, 'does-not-exist').split(Path.sep).join('/')
      expect(await mediaFolderStructure.ensureDefaultConfig(missingFolder)).to.equal('failed')
      expect(Logger.warn.calledOnce).to.be.true
    })
  })

  describe('groupFileItemsIntoLibraryItemDirs', () => {
    it('never treats a config file as part of a library item', () => {
      const fileItems = ['Author/Series/mediaFolderStructure.json', 'Author/Series/Book/audio.mp3', 'Author/Series/Book/MEDIAFOLDERSTRUCTURE.json'].map((filePath) => ({
        name: Path.basename(filePath),
        reldirpath: Path.dirname(filePath),
        extension: Path.extname(filePath),
        deep: filePath.split('/').length - 1
      }))
      // includeNonMediaFiles=true is what the watcher uses
      expect(scanUtils.groupFileItemsIntoLibraryItemDirs('book', fileItems, false, true)).to.deep.equal({
        'Author/Series/Book': ['audio.mp3']
      })
    })
  })
})
