const Path = require('path')
const os = require('os')
const fs = require('fs')
const chai = require('chai')
const expect = chai.expect
const sinon = require('sinon')
const Logger = require('../../../server/Logger')
const mediaFolderStructure = require('../../../server/utils/mediaFolderStructure')
const scanUtils = require('../../../server/utils/scandir')
const AudioFileScanner = require('../../../server/scanner/AudioFileScanner')

const PART_PATTERNS = ['{ignore} ({part} of {ignore})', 'part {part}', '{ignore} cd{part}']

/** fileItems in the format of fileUtils.recurseFiles, paths relative to the library folder */
function toFileItems(filePaths) {
  return filePaths.map((filePath) => {
    const dirname = Path.posix.dirname(filePath)
    return {
      name: Path.posix.basename(filePath),
      path: filePath,
      reldirpath: dirname === '.' ? '' : dirname,
      extension: Path.extname(filePath),
      deep: filePath.split('/').length - 1
    }
  })
}

/**
 * Resolver from a map of folder -> options, inherited like createGroupingResolver does
 * @param {Object<string, Object>} configsByDir
 */
function fakeResolver(configsByDir) {
  return {
    hasGroupingConfig: true,
    getOptions: (dir) => {
      const parts = (dir || '').split('/').filter((p) => !!p)
      const resolved = {}
      for (let i = parts.length; i >= 0; i--) {
        const config = configsByDir[parts.slice(0, i).join('/')]
        if (!config) continue
        for (const key in config) if (resolved[key] === undefined) resolved[key] = config[key]
      }
      if (resolved.partFolderPatterns) resolved.partFolderPatterns = resolved.partFolderPatterns.map((p) => mediaFolderStructure.compilePartFolderPattern(p))
      return { ...mediaFolderStructure.DEFAULT_GROUPING_OPTIONS, ...resolved }
    }
  }
}

function group(filePaths, resolver) {
  const result = scanUtils.groupFileItemsIntoLibraryItemDirs('book', toFileItems(filePaths), false, false, resolver)
  // Sort file lists so results compare independent of input order
  for (const key in result) if (Array.isArray(result[key])) result[key].sort()
  return result
}

const BARSOOM_FILES = [
  'Barsoom/001 - Opening Credits.m4b',
  'Barsoom/137 - End Credits.m4b',
  'Barsoom/Barsoom Series Collection [B01C7PCUOO].pdf',
  'Barsoom/cover.jpg',
  'Barsoom/1 - A Princess of Mars (2016) - Edgar Rice Burroughs/002 - Chapter 1.m4b',
  'Barsoom/1 - A Princess of Mars (2016) - Edgar Rice Burroughs/003 - Chapter 2.m4b',
  'Barsoom/1 - A Princess of Mars (2016) - Edgar Rice Burroughs/cover.jpg',
  'Barsoom/2 - The Gods of Mars (2016) - Edgar Rice Burroughs/030 - Chapter 1.m4b'
]

describe('mediaFolderStructure grouping', () => {
  beforeEach(() => {
    global.ServerSettings = { scannerParseSubtitle: false }
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')
    sinon.stub(Logger, 'debug')
  })

  afterEach(() => {
    sinon.restore()
  })

  describe('parseConfig', () => {
    it('accepts a file with only grouping options', () => {
      const config = mediaFolderStructure.parseConfig(JSON.stringify({ version: 1, subfolders: 'merge', partFolderPatterns: PART_PATTERNS }))
      expect(config.patterns).to.be.null
      expect(config.subfolders).to.equal('merge')
      expect(config.partFolderPatterns).to.have.length(3)
      expect(config.warnings).to.be.empty
    })

    it('warns about unknown keys such as typos', () => {
      const config = mediaFolderStructure.parseConfig(JSON.stringify({ version: 1, partFolderPaterns: PART_PATTERNS }))
      expect(config.partFolderPatterns).to.be.undefined
      expect(config.warnings).to.have.length(1)
      expect(config.warnings[0]).to.include('partFolderPaterns')
    })

    it('rejects invalid grouping values', () => {
      expect(() => mediaFolderStructure.parseConfig(JSON.stringify({ subfolders: 'splt' }))).to.throw(/subfolders/)
      expect(() => mediaFolderStructure.parseConfig(JSON.stringify({ looseFiles: 'drop' }))).to.throw(/looseFiles/)
      expect(() => mediaFolderStructure.parseConfig(JSON.stringify({ partFolderPatterns: 'part {part}' }))).to.throw(/array/)
      expect(() => mediaFolderStructure.parseConfig('[]')).to.throw()
    })

    it('validates part folder patterns', () => {
      expect(() => mediaFolderStructure.compilePartFolderPattern('part {part}')).to.not.throw()
      expect(() => mediaFolderStructure.compilePartFolderPattern('part')).to.throw(/\{part\}/)
      expect(() => mediaFolderStructure.compilePartFolderPattern('{part}/{part}')).to.throw(/single folder/)
      expect(() => mediaFolderStructure.compilePartFolderPattern('{title} {part}')).to.throw(/\{title\}/)
      expect(() => mediaFolderStructure.compilePattern('{title}/part {part}')).to.throw(/partFolderPatterns/)
    })
  })

  describe('getPartNumber', () => {
    const patterns = PART_PATTERNS.map((p) => mediaFolderStructure.compilePartFolderPattern(p))

    it('matches the real part folder names', () => {
      expect(mediaFolderStructure.getPartNumber('Mistborn 1 - The Final Empire (1 of 3)', patterns)).to.equal(1)
      expect(mediaFolderStructure.getPartNumber('Mistborn 6 - The Bands of Mourning (2 of 2)', patterns)).to.equal(2)
      expect(mediaFolderStructure.getPartNumber('Part 5', patterns)).to.equal(5)
      expect(mediaFolderStructure.getPartNumber('part 6', patterns)).to.equal(6)
      expect(mediaFolderStructure.getPartNumber('Power of Habit CD9', patterns)).to.equal(9)
    })

    it('always applies the built-in cd/disc/disk rule', () => {
      expect(mediaFolderStructure.getPartNumber('CD 2')).to.equal(2)
      expect(mediaFolderStructure.getPartNumber('disc03', [])).to.equal(3)
      expect(mediaFolderStructure.getPartNumber('Power of Habit CD9')).to.be.null
    })

    it('returns null for other folders', () => {
      expect(mediaFolderStructure.getPartNumber('1 - A Princess of Mars (2016) - Edgar Rice Burroughs', patterns)).to.be.null
      expect(mediaFolderStructure.getPartNumber('Partisan', patterns)).to.be.null
    })
  })

  describe('groupFileItemsIntoLibraryItemDirs with grouping options', () => {
    it('without grouping config the built-in grouping is used (series folder swallows its books)', () => {
      expect(Object.keys(group(BARSOOM_FILES, null))).to.deep.equal(['Barsoom'])
      expect(Object.keys(group(BARSOOM_FILES, { hasGroupingConfig: false, getOptions: () => ({}) }))).to.deep.equal(['Barsoom'])
    })

    it('"split" + "separate": subfolders are books, loose files are their own item', () => {
      expect(group(BARSOOM_FILES, fakeResolver({ '': { subfolders: 'split', looseFiles: 'separate' } }))).to.deep.equal({
        Barsoom: ['001 - Opening Credits.m4b', '137 - End Credits.m4b', 'Barsoom Series Collection [B01C7PCUOO].pdf', 'cover.jpg'],
        'Barsoom/1 - A Princess of Mars (2016) - Edgar Rice Burroughs': ['002 - Chapter 1.m4b', '003 - Chapter 2.m4b', 'cover.jpg'],
        'Barsoom/2 - The Gods of Mars (2016) - Edgar Rice Burroughs': ['030 - Chapter 1.m4b']
      })
    })

    it('"split" + "ignore": loose files are left out', () => {
      const result = group(BARSOOM_FILES, fakeResolver({ '': { subfolders: 'split', looseFiles: 'ignore' } }))
      expect(Object.keys(result).sort()).to.deep.equal(['Barsoom/1 - A Princess of Mars (2016) - Edgar Rice Burroughs', 'Barsoom/2 - The Gods of Mars (2016) - Edgar Rice Burroughs'])
    })

    it('"split" + "ignore" keeps normal book folders that have no books below them', () => {
      const result = group(['Book One/01.m4b', 'Book One/cover.jpg'], fakeResolver({ '': { subfolders: 'split', looseFiles: 'ignore' } }))
      expect(result).to.deep.equal({ 'Book One': ['01.m4b', 'cover.jpg'] })
    })

    it('"merge" keeps a book with its ebook subfolder together (Mistborn 3 layout)', () => {
      const files = [
        'Cosmere/06 - Mistborn - 3 - The Hero of Ages - GA/MISTBORN0301.mp3',
        'Cosmere/06 - Mistborn - 3 - The Hero of Ages - GA/MISTBORN0302.mp3',
        'Cosmere/06 - Mistborn - 3 - The Hero of Ages - GA/Hero of Ages [epub,mobi]/The Hero of Ages.epub',
        'Cosmere/06 - Mistborn - 3 - The Hero of Ages - GA/Hero of Ages [epub,mobi]/metadata.opf'
      ]
      expect(group(files, fakeResolver({ '': { subfolders: 'merge' } }))).to.deep.equal({
        'Cosmere/06 - Mistborn - 3 - The Hero of Ages - GA': ['Hero of Ages [epub,mobi]/The Hero of Ages.epub', 'Hero of Ages [epub,mobi]/metadata.opf', 'MISTBORN0301.mp3', 'MISTBORN0302.mp3']
      })
    })

    it('options are inherited per key from the nearest config', () => {
      const files = [...BARSOOM_FILES, 'Other/Pearl of Great Price/intro.mp3', 'Other/Pearl of Great Price/01 - Moses/moses1.mp3']
      const result = group(files, fakeResolver({ '': { subfolders: 'split' }, Other: { subfolders: 'merge' } }))
      expect(result['Other/Pearl of Great Price']).to.deep.equal(['01 - Moses/moses1.mp3', 'intro.mp3'])
      expect(result['Barsoom/2 - The Gods of Mars (2016) - Edgar Rice Burroughs']).to.deep.equal(['030 - Chapter 1.m4b'])
    })

    it('merges part folders into the book above them', () => {
      const files = [
        'Cosmere/04 - Mistborn - 1 - The Final Empire - GA/Mistborn 1 - The Final Empire (1 of 3)/01.mp3',
        'Cosmere/04 - Mistborn - 1 - The Final Empire - GA/Mistborn 1 - The Final Empire (2 of 3)/01.mp3',
        'Cosmere/12 - Stormlight Archive - 1 - The Way of Kings - GA/Part 1/a.mp3',
        'Cosmere/12 - Stormlight Archive - 1 - The Way of Kings - GA/Part 1/cover.jpg',
        'Cosmere/12 - Stormlight Archive - 1 - The Way of Kings - GA/part 2/b.mp3',
        'The Power of Habit (2012) - Charles Duhigg/Power of Habit CD1/01.mp3',
        'The Power of Habit (2012) - Charles Duhigg/Power of Habit CD2/01.mp3',
        'Legacy Book/CD 1/01.mp3',
        'Part 1/root-level-part.mp3'
      ]
      expect(group(files, fakeResolver({ '': { partFolderPatterns: PART_PATTERNS } }))).to.deep.equal({
        'Cosmere/04 - Mistborn - 1 - The Final Empire - GA': ['Mistborn 1 - The Final Empire (1 of 3)/01.mp3', 'Mistborn 1 - The Final Empire (2 of 3)/01.mp3'],
        'Cosmere/12 - Stormlight Archive - 1 - The Way of Kings - GA': ['Part 1/a.mp3', 'Part 1/cover.jpg', 'part 2/b.mp3'],
        'The Power of Habit (2012) - Charles Duhigg': ['Power of Habit CD1/01.mp3', 'Power of Habit CD2/01.mp3'],
        'Legacy Book': ['CD 1/01.mp3'],
        'Part 1': ['root-level-part.mp3']
      })
    })

    it('the result does not depend on file order', () => {
      const resolver = fakeResolver({ '': { subfolders: 'split', partFolderPatterns: PART_PATTERNS } })
      const files = [...BARSOOM_FILES, 'Book/Part 1/a.mp3', 'Book/Part 2/b.mp3', 'Book/intro.mp3']
      const expected = group(files, resolver)
      expect(group([...files].reverse(), resolver)).to.deep.equal(expected)
      const moved = [5, 0, 9, 2]
      const shuffled = [...moved.map((i) => files[i]), ...files.filter((_, i) => !moved.includes(i))]
      expect(group(shuffled, resolver)).to.deep.equal(expected)
    })

    it('never includes config files', () => {
      const result = group(['Barsoom/mediaFolderStructure.json', ...BARSOOM_FILES], fakeResolver({ '': { subfolders: 'split' } }))
      expect(result.Barsoom).to.not.include('mediaFolderStructure.json')
    })
  })

  describe('createGroupingResolver', () => {
    let tmpDir
    let libraryFolder

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(Path.join(os.tmpdir(), 'abs-mfs-grp-'))
      libraryFolder = tmpDir.split(Path.sep).join('/')
    })

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    function writeConfig(relDir, config) {
      const dir = Path.join(tmpDir, relDir)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(Path.join(dir, mediaFolderStructure.CONFIG_FILENAME), JSON.stringify(config))
    }

    it('inherits each option from the nearest config that sets it', async () => {
      writeConfig('', { version: 1, subfolders: 'split', looseFiles: 'ignore' })
      writeConfig('1) Audiobooks2', { version: 1, subfolders: 'merge', partFolderPatterns: PART_PATTERNS })
      const resolver = await mediaFolderStructure.createGroupingResolver(libraryFolder, ['0) Audiobooks/Barsoom', '1) Audiobooks2/Cosmere/Book'])

      expect(resolver.hasGroupingConfig).to.be.true
      expect(resolver.getOptions('0) Audiobooks/Barsoom')).to.include({ subfolders: 'split', looseFiles: 'ignore' })
      expect(resolver.getOptions('0) Audiobooks/Barsoom').partFolderPatterns).to.be.empty
      const audiobooks2Options = resolver.getOptions('1) Audiobooks2/Cosmere/Book')
      expect(audiobooks2Options).to.include({ subfolders: 'merge', looseFiles: 'ignore' })
      expect(audiobooks2Options.partFolderPatterns).to.have.length(3)
    })

    it('has no grouping config when files only set patterns', async () => {
      writeConfig('', { version: 1, patterns: ['**/{title}'] })
      const resolver = await mediaFolderStructure.createGroupingResolver(libraryFolder, ['Book'])
      expect(resolver.hasGroupingConfig).to.be.false
      expect(resolver.getOptions('Book')).to.deep.equal(mediaFolderStructure.DEFAULT_GROUPING_OPTIONS)
    })

    it('uses the file listing to find configs without reading other folders', async () => {
      writeConfig('A', { subfolders: 'split' })
      writeConfig('B', { subfolders: 'split' })
      // The listing only contains the config in A, so B is never read from disk
      const fileItems = toFileItems(['A/mediaFolderStructure.json', 'A/Book/01.mp3', 'B/Book/01.mp3'])
      const resolver = await mediaFolderStructure.createGroupingResolver(libraryFolder, ['A/Book', 'B/Book'], { fileItems })
      expect(resolver.getOptions('A/Book').subfolders).to.equal('split')
      expect(resolver.getOptions('B/Book').subfolders).to.equal('merge')
    })

    it('logs unknown keys as warnings', async () => {
      writeConfig('', { version: 1, partFolderPaterns: PART_PATTERNS })
      const log = sinon.spy()
      await mediaFolderStructure.createGroupingResolver(libraryFolder, ['Book'], { log })
      expect(log.calledWith('warn')).to.be.true
      expect(log.firstCall.args[1]).to.include('partFolderPaterns')
    })
  })

  describe('track order from part folders', () => {
    const libraryFile = (relPath) => ({ metadata: { filename: Path.posix.basename(relPath), path: `/books/Book/${relPath}`, relPath } })

    it('uses {part} as the disc number', () => {
      const mediaMetadata = { title: 'The Way of Kings', partFolderPatterns: PART_PATTERNS.map((p) => mediaFolderStructure.compilePartFolderPattern(p)) }
      expect(AudioFileScanner.getTrackAndDiscNumberFromFilename(mediaMetadata, libraryFile('Part 3/07 - chapter.mp3'))).to.deep.equal({ trackNumber: 7, discNumber: 3 })
      expect(AudioFileScanner.getTrackAndDiscNumberFromFilename(mediaMetadata, libraryFile('Mistborn 1 - The Final Empire (2 of 3)/01.mp3')).discNumber).to.equal(2)
    })

    // Way of Kings: part folders give discs 1-3, but every file has disc 1 in its meta tags
    const wayOfKingsFiles = () =>
      [3, 2, 1].flatMap((disc) => [1, 2].map((track) => ({ relPath: `Part ${disc}/[0${disc}-0${track}].mp3`, discNumFromFilename: disc, trackNumFromFilename: 1, discNumFromMeta: 1, trackNumFromMeta: track })))

    it('orders by part folder when meta tags have the same disc on every file', () => {
      const ordered = AudioFileScanner.runSmartTrackOrder('Book', wayOfKingsFiles(), { preferPartFolderDiscs: true })
      expect(ordered.map((af) => af.relPath)).to.deep.equal(['Part 1/[01-01].mp3', 'Part 1/[01-02].mp3', 'Part 2/[02-01].mp3', 'Part 2/[02-02].mp3', 'Part 3/[03-01].mp3', 'Part 3/[03-02].mp3'])
      expect(ordered.map((af) => af.index)).to.deep.equal([1, 2, 3, 4, 5, 6])
    })

    it('keeps the built-in disc choice without part folder patterns', () => {
      const ordered = AudioFileScanner.runSmartTrackOrder('Book', wayOfKingsFiles())
      // Meta disc wins (all 1), so parts interleave by track number, as before this change
      expect(ordered.map((af) => af.trackNumFromMeta)).to.deep.equal([1, 1, 1, 2, 2, 2])
    })

    it('still prefers meta discs when they differ', () => {
      const files = wayOfKingsFiles().map((af) => ({ ...af, discNumFromMeta: af.discNumFromFilename }))
      const ordered = AudioFileScanner.runSmartTrackOrder('Book', files, { preferPartFolderDiscs: true })
      expect(ordered.map((af) => af.relPath)[0]).to.equal('Part 1/[01-01].mp3')
    })

    it('is unchanged without part folder patterns', () => {
      expect(AudioFileScanner.getTrackAndDiscNumberFromFilename({ title: 'x' }, libraryFile('Part 3/07 - chapter.mp3'))).to.deep.equal({ trackNumber: 7, discNumber: null })
      expect(AudioFileScanner.getTrackAndDiscNumberFromFilename({ title: 'x' }, libraryFile('CD 2/07 - chapter.mp3')).discNumber).to.equal(2)
    })
  })
})
