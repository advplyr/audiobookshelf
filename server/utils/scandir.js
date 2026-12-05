const Path = require('path')
const { filePathToPOSIX } = require('./fileUtils')
const globals = require('./globals')
const LibraryFile = require('../objects/files/LibraryFile')
const parseNameString = require('./parsers/parseNameString')
const mediaFolderStructure = require('./mediaFolderStructure')

/**
 * @typedef LibraryItemFilenameMetadata
 * @property {string} title
 * @property {string} subtitle Book mediaType only
 * @property {string} asin Book mediaType only
 * @property {string[]} authors Book mediaType only
 * @property {string[]} narrators Book mediaType only
 * @property {string} seriesName Book mediaType only
 * @property {string} seriesSequence Book mediaType only
 * @property {string} publishedYear Book mediaType only
 */

function isMediaFile(mediaType, ext, audiobooksOnly = false) {
  if (!ext) return false
  const extclean = ext.slice(1).toLowerCase()
  if (mediaType === 'podcast') return globals.SupportedAudioTypes.includes(extclean)
  else if (audiobooksOnly) return globals.SupportedAudioTypes.includes(extclean)
  return globals.SupportedAudioTypes.includes(extclean) || globals.SupportedEbookTypes.includes(extclean)
}

function isScannableNonMediaFile(ext) {
  if (!ext) return false
  const extclean = ext.slice(1).toLowerCase()
  return globals.TextFileTypes.includes(extclean) || globals.MetadataFileTypes.includes(extclean) || globals.SupportedImageTypes.includes(extclean)
}

function checkFilepathIsAudioFile(filepath) {
  const ext = Path.extname(filepath)
  if (!ext) return false
  const extclean = ext.slice(1).toLowerCase()
  return globals.SupportedAudioTypes.includes(extclean)
}
module.exports.checkFilepathIsAudioFile = checkFilepathIsAudioFile

/**
 * @param {string} mediaType
 * @param {import('./fileUtils').FilePathItem[]} fileItems
 * @param {boolean} audiobooksOnly
 * @param {boolean} [includeNonMediaFiles=false] - Used by the watcher to re-scan when covers/metadata files are added/removed
 * @param {import('./mediaFolderStructure').GroupingResolver} [groupingResolver] - grouping options from mediaFolderStructure.json files (book libraries)
 * @returns {Record<string,string[]>} map of files grouped into potential libarary item dirs
 */
function groupFileItemsIntoLibraryItemDirs(mediaType, fileItems, audiobooksOnly, includeNonMediaFiles = false, groupingResolver = null) {
  // Step 1: Filter out non-book-media files in root dir (with depth of 0)
  //     - mediaFolderStructure.json config files are never part of a library item
  const configFilename = mediaFolderStructure.CONFIG_FILENAME.toLowerCase()
  const itemsFiltered = fileItems.filter((i) => {
    if (i.name?.toLowerCase() === configFilename) return false
    return i.deep > 0 || (mediaType === 'book' && isMediaFile(mediaType, i.extension, audiobooksOnly))
  })

  // Step 2: Separate media files and other files
  //     - Directories without a media file will not be included (unless includeNonMediaFiles is true)
  /** @type {import('./fileUtils').FilePathItem[]} */
  const mediaFileItems = []
  /** @type {import('./fileUtils').FilePathItem[]} */
  const otherFileItems = []
  itemsFiltered.forEach((item) => {
    if (isMediaFile(mediaType, item.extension, audiobooksOnly) || (includeNonMediaFiles && isScannableNonMediaFile(item.extension))) {
      mediaFileItems.push(item)
    } else {
      otherFileItems.push(item)
    }
  })

  // Configured grouping (mediaFolderStructure.json): only when a config file sets a grouping option
  if (mediaType === 'book' && groupingResolver?.hasGroupingConfig) {
    return groupBookFileItemsWithOptions(mediaFileItems, otherFileItems, groupingResolver.getOptions)
  }

  // Step 3: Group media files (or non-media files if includeNonMediaFiles is true) in library items
  const libraryItemGroup = {}
  mediaFileItems.forEach((item) => {
    const dirparts = item.reldirpath.split('/').filter((p) => !!p)
    const numparts = dirparts.length
    let _path = ''

    if (!dirparts.length) {
      // Media file in root
      libraryItemGroup[item.name] = item.name
    } else {
      // Iterate over directories in path
      for (let i = 0; i < numparts; i++) {
        const dirpart = dirparts.shift()
        _path = Path.posix.join(_path, dirpart)

        if (libraryItemGroup[_path]) {
          // Directory already has files, add file
          const relpath = Path.posix.join(dirparts.join('/'), item.name)
          libraryItemGroup[_path].push(relpath)
          return
        } else if (!dirparts.length) {
          // This is the last directory, create group
          libraryItemGroup[_path] = [item.name]
          return
        } else if (dirparts.length === 1 && /^(cd|dis[ck])\s*\d{1,3}$/i.test(dirparts[0])) {
          // Next directory is the last and is a CD dir, create group
          libraryItemGroup[_path] = [Path.posix.join(dirparts[0], item.name)]
          return
        }
      }
    }
  })

  // Step 4: Add other files into library item groups
  otherFileItems.forEach((item) => {
    const dirparts = item.reldirpath.split('/')
    const numparts = dirparts.length
    let _path = ''

    // Iterate over directories in path
    for (let i = 0; i < numparts; i++) {
      const dirpart = dirparts.shift()
      _path = Path.posix.join(_path, dirpart)
      if (libraryItemGroup[_path]) {
        // Directory is audiobook group
        const relpath = Path.posix.join(dirparts.join('/'), item.name)
        libraryItemGroup[_path].push(relpath)
        return
      }
    }
  })
  return libraryItemGroup
}
module.exports.groupFileItemsIntoLibraryItemDirs = groupFileItemsIntoLibraryItemDirs

/**
 * Group book files using grouping options from mediaFolderStructure.json files.
 * Unlike the built-in grouping, the result does not depend on the order of fileItems.
 *
 * - Part folders (built-in "cd N"/"disc N" or a "partFolderPatterns" match on the parent's options)
 *   belong to the book in their parent folder.
 * - A folder with media is a book. A deeper book folder is merged into the shallowest book folder above it
 *   whose "subfolders" option is "merge". With "split" the deeper folders stay separate books, and the folder's
 *   own media files are their own item ("looseFiles": "separate") or left out ("ignore").
 * - Non-media files go to the deepest book folder that contains them.
 *
 * @param {import('./fileUtils').FilePathItem[]} mediaFileItems
 * @param {import('./fileUtils').FilePathItem[]} otherFileItems
 * @param {(dirRelPath: string) => import('./mediaFolderStructure').GroupingOptions} getOptions
 * @returns {Record<string,string[]|string>}
 */
function groupBookFileItemsWithOptions(mediaFileItems, otherFileItems, getOptions) {
  const libraryItemGroup = {}
  const parentDir = (dir) => (dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '')
  const baseName = (dir) => dir.slice(dir.lastIndexOf('/') + 1)

  // Folder that a media folder belongs to (its parent if it is a part folder)
  const effectiveDirCache = new Map()
  const effectiveDir = (dir) => {
    if (effectiveDirCache.has(dir)) return effectiveDirCache.get(dir)
    const parent = parentDir(dir)
    const isPart = !!parent && mediaFolderStructure.getPartNumber(baseName(dir), getOptions(parent).partFolderPatterns) !== null
    const result = isPart ? parent : dir
    effectiveDirCache.set(dir, result)
    return result
  }

  const mediaDirs = new Set()
  for (const item of mediaFileItems) {
    if (item.reldirpath) mediaDirs.add(item.reldirpath)
  }
  const candidates = new Set([...mediaDirs].map(effectiveDir))

  // Shallowest candidate above with "merge" swallows the folder, otherwise the folder is its own book.
  // Shallowest (not nearest) on purpose: the built-in grouping lets the top media folder swallow everything below it,
  // so with no "split" anywhere the result is the same as the built-in grouping.
  const ownerCache = new Map()
  const ownerOf = (dir) => {
    if (ownerCache.has(dir)) return ownerCache.get(dir)
    const parts = dir.split('/')
    let owner = dir
    for (let i = 1; i < parts.length; i++) {
      const ancestor = parts.slice(0, i).join('/')
      if (candidates.has(ancestor) && getOptions(ancestor).subfolders !== 'split') {
        owner = ancestor
        break
      }
    }
    ownerCache.set(dir, owner)
    return owner
  }

  // Split folders that have separate books below them, and whose loose files are ignored.
  // Only when there IS a book below: a "split" + "ignore" folder without book subfolders is just an ordinary book,
  // and ignoring its files would make a real book disappear.
  const ignoredDirs = new Set()
  for (const dir of candidates) {
    if (ownerOf(dir) !== dir) continue
    const options = getOptions(dir)
    if (options.subfolders !== 'split' || options.looseFiles !== 'ignore') continue
    const hasBookBelow = [...candidates].some((c) => c.startsWith(dir + '/') && ownerOf(c) !== dir)
    if (hasBookBelow) ignoredDirs.add(dir)
  }

  for (const item of mediaFileItems) {
    if (!item.reldirpath) {
      // Media file in root: key and value are both the file name. Callers recognize a single file library item by
      // the value being equal to its key (LibraryScanner.scanFolder), same as the built-in grouping
      libraryItemGroup[item.name] = item.name
      continue
    }
    const owner = ownerOf(effectiveDir(item.reldirpath))
    if (ignoredDirs.has(owner)) continue
    const relpath = Path.posix.relative(owner, Path.posix.join(item.reldirpath, item.name))
    if (!Array.isArray(libraryItemGroup[owner])) libraryItemGroup[owner] = []
    libraryItemGroup[owner].push(relpath)
  }

  for (const item of otherFileItems) {
    // Deepest book folder containing the file
    let dir = item.reldirpath || ''
    while (dir) {
      if (Array.isArray(libraryItemGroup[dir])) {
        libraryItemGroup[dir].push(Path.posix.relative(dir, Path.posix.join(item.reldirpath, item.name)))
        break
      }
      dir = parentDir(dir)
    }
  }

  return libraryItemGroup
}

/**
 * Get LibraryFile from filepath
 * @param {string} libraryItemPath
 * @param {string[]} files
 * @returns {import('../objects/files/LibraryFile')}
 */
function buildLibraryFile(libraryItemPath, files) {
  return Promise.all(
    files.map(async (file) => {
      const filePath = Path.posix.join(libraryItemPath, file)
      const newLibraryFile = new LibraryFile()
      await newLibraryFile.setDataFromPath(filePath, file)
      return newLibraryFile
    })
  )
}
module.exports.buildLibraryFile = buildLibraryFile

/**
 * Get details parsed from filenames
 *
 * @param {string} relPath
 * @param {boolean} parseSubtitle
 * @param {import('./mediaFolderStructure').FolderStructureCaptures} [structureCaptures] values matched by a mediaFolderStructure.json pattern
 * @returns {LibraryItemFilenameMetadata}
 */
function getBookDataFromDir(relPath, parseSubtitle = false, structureCaptures = null) {
  if (structureCaptures) return getBookDataFromStructureCaptures(structureCaptures, parseSubtitle)

  const splitDir = relPath.split('/')

  const titleFolder = splitDir.pop() // Audio files will always be in the directory named for the title
  const series = splitDir.length > 1 ? splitDir.pop() : null // If there are at least 2 more directories, next furthest will be the series
  const author = splitDir.length > 0 ? splitDir.pop() : null // There could be many more directories, but only the top 3 are used for naming /author/series/title/

  // Each extractor strips one piece of metadata and returns the remaining folder name.
  const [afterAsin, asin] = getASIN(titleFolder)
  const [afterNarrators, narrators] = getNarrator(afterAsin)
  const [afterSequence, sequence] = series ? getSequence(afterNarrators) : [afterNarrators, null]
  const [afterYear, publishedYear] = getPublishedYear(afterSequence)
  const [title, subtitle] = parseSubtitle ? getSubtitle(afterYear) : [afterYear, null]

  return {
    title,
    subtitle,
    asin,
    authors: parseNameString.parse(author)?.names || [],
    narrators: parseNameString.parse(narrators)?.names || [],
    seriesName: series,
    seriesSequence: sequence,
    publishedYear
  }
}
module.exports.getBookDataFromDir = getBookDataFromDir

/**
 * Turn the "꞉" (U+A789 modifier letter colon) used in Windows-safe file and folder names back into ":".
 * Only applied to values taken from names by a mediaFolderStructure.json pattern, the built-in parsing keeps names as is.
 * @param {string} value
 * @returns {string}
 */
function restoreColons(value) {
  return typeof value === 'string' ? value.replace(/꞉/g, ':') : value
}
module.exports.restoreColons = restoreColons

/**
 * Build book details from values matched by a mediaFolderStructure.json pattern.
 * The built-in title extractors still run on {title}, but only for fields the pattern did not capture,
 * so the default pattern set gives the same result as the built-in parsing, except that "꞉" becomes ":".
 *
 * @param {import('./mediaFolderStructure').FolderStructureCaptures} captures
 * @param {boolean} parseSubtitle
 * @returns {LibraryItemFilenameMetadata}
 */
function getBookDataFromStructureCaptures(captures, parseSubtitle) {
  // Colons first, so the title extractors below and the author/narrator name parsing see the real ":"
  captures = Object.fromEntries(Object.entries(captures).map(([key, value]) => [key, restoreColons(value)]))

  const series = captures.series || null
  let remaining = captures.title

  let asin = captures.asin || null
  if (!asin) [remaining, asin] = getASIN(remaining)

  let narrators = captures.narrator || null
  if (!narrators) [remaining, narrators] = getNarrator(remaining)

  let sequence = null
  if (captures.sequence) {
    // "03" -> "3", "3.50" -> "3.5": same form getSequence stores, so one series doesn't get "03" and "3" side by side
    sequence = isNaN(captures.sequence) ? captures.sequence : Number(captures.sequence).toString()
  } else if (series) {
    ;[remaining, sequence] = getSequence(remaining)
  }

  let publishedYear = captures.year || null
  if (!publishedYear) [remaining, publishedYear] = getPublishedYear(remaining)

  let subtitle = captures.subtitle || null
  let title = remaining
  if (!subtitle && parseSubtitle) [title, subtitle] = getSubtitle(remaining)

  return {
    title,
    subtitle,
    asin,
    authors: parseNameString.parse(captures.author || null)?.names || [],
    narrators: parseNameString.parse(narrators)?.names || [],
    seriesName: series,
    seriesSequence: sequence,
    publishedYear
  }
}

/**
 * Extract narrator from folder name
 *
 * @param {string} folder
 * @returns {[string, string]} [folder, narrator]
 */
function getNarrator(folder) {
  const pattern = /^(?<title>.*) \{(?<narrators>.*)\}$/
  const match = folder.match(pattern)
  return match ? [match.groups.title, match.groups.narrators] : [folder, null]
}

/**
 * Extract series sequence from folder name
 *
 * @example
 * 'Book 2 - Title - Subtitle'
 * 'Title - Subtitle - Vol 12'
 * 'Title - volume 9 - Subtitle'
 * 'Vol. 3 Title Here - Subtitle'
 * '1980 - Book 2 - Title'
 * 'Volume 12. Title - Subtitle'
 * '100 - Book Title'
 * '6. Title'
 * '0.5 - Book Title'
 *
 * @param {string} folder
 * @returns {[string, string]} [folder, sequence]
 */
function getSequence(folder) {
  // Matches a valid volume string. Also matches a book whose title starts with a 1 to 3 digit number. Will handle that later.
  const pattern = /^(?<volumeLabel>vol\.? |volume |book )?(?<sequence>\d{0,3}(?:\.\d{1,2})?)(?<trailingDot>\.?)(?: (?<suffix>.*))?$/i

  let volumeNumber = null
  const parts = folder.split(' - ')
  for (let i = 0; i < parts.length; i++) {
    const match = parts[i].match(pattern)
    // This excludes '101 Dalmations' but includes '101. Dalmations'
    if (match && !(match.groups.suffix && !(match.groups.volumeLabel || match.groups.trailingDot))) {
      volumeNumber = isNaN(match.groups.sequence) ? match.groups.sequence : Number(match.groups.sequence).toString()
      parts[i] = match.groups.suffix
      if (!parts[i]) {
        parts.splice(i, 1)
      }
      break
    }
  }

  folder = parts.join(' - ')
  return [folder, volumeNumber]
}

/**
 * Extract published year from folder name
 *
 * @param {string} folder
 * @returns {[string, string]} [folder, publishedYear]
 */
function getPublishedYear(folder) {
  let publishedYear = null

  const pattern = /^ *\(?([0-9]{4})\)? * - *(.+)/ //Matches #### - title or (####) - title
  const match = folder.match(pattern)
  if (match) {
    publishedYear = match[1]
    folder = match[2]
  }

  return [folder, publishedYear]
}

/**
 * Extract subtitle from folder name
 *
 * @param {string} folder
 * @returns {[string, string]} [folder, subtitle]
 */
function getSubtitle(folder) {
  // Subtitle is everything after " - "
  const splitTitle = folder.split(' - ')
  return [splitTitle.shift(), splitTitle.join(' - ')]
}

/**
 * Extract asin from folder name
 *
 * @param {string} folder
 * @returns {[string, string]} [folder, asin]
 */
function getASIN(folder) {
  let asin = null

  const pattern = /(?: |^)\[([A-Z0-9]{10})](?= |$)/ // Matches "[B0015T963C]"
  const match = folder.match(pattern)
  if (match) {
    asin = match[1]
    folder = folder.replace(match[0], '')
  }
  return [folder.trim(), asin]
}

/**
 *
 * @param {string} relPath
 * @returns {LibraryItemFilenameMetadata}
 */
function getPodcastDataFromDir(relPath) {
  const splitDir = relPath.split('/')

  // Audio files will always be in the directory named for the title
  const title = splitDir.pop()
  return {
    title
  }
}

/**
 *
 * @param {string} libraryMediaType
 * @param {string} folderPath
 * @param {string} relPath
 * @param {Object} [options]
 * @param {Map} [options.folderStructureCache] share between items in one scan to read each mediaFolderStructure.json once
 * @param {Function} [options.log] (level: 'info'|'warn'|'error', message) => void
 * @param {import('./mediaFolderStructure').GroupingResolver} [options.groupingResolver] must know about relPath
 * @returns {Promise<{ mediaMetadata: LibraryItemFilenameMetadata, relPath: string, path: string}>}
 */
async function getDataFromMediaDir(libraryMediaType, folderPath, relPath, options = {}) {
  relPath = filePathToPOSIX(relPath)
  folderPath = filePathToPOSIX(folderPath)
  let fullPath = Path.posix.join(folderPath, relPath)
  let mediaMetadata = null

  if (libraryMediaType === 'podcast') {
    mediaMetadata = getPodcastDataFromDir(relPath)
  } else {
    // book
    const structureMatch = await mediaFolderStructure.resolveFolderStructure(folderPath, relPath, {
      cache: options.folderStructureCache,
      log: options.log
    })
    mediaMetadata = getBookDataFromDir(relPath, !!global.ServerSettings.scannerParseSubtitle, structureMatch?.captures)

    // Part folder patterns are used by the AudioFileScanner for track order (not stored)
    const partFolderPatterns = options.groupingResolver?.getOptions(relPath).partFolderPatterns
    if (partFolderPatterns?.length) mediaMetadata.partFolderPatterns = partFolderPatterns
  }

  return {
    mediaMetadata,
    relPath,
    path: fullPath
  }
}
module.exports.getDataFromMediaDir = getDataFromMediaDir
