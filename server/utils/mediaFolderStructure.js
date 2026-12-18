const Path = require('path')
const fsPromises = require('fs').promises
const Logger = require('../Logger')

/**
 * Configurable folder structure for book libraries.
 *
 * A `mediaFolderStructure.json` file (filename matched case-insensitively) can be placed in the
 * library folder or in any subfolder of it. It applies to all books below that folder:
 *
 *   {
 *     "version": 1,
 *     "patterns": [
 *       "**\/{series}/{sequence} - {title} ({year}) - {author}",
 *       "**\/{title} ({year}) - {author}"
 *     ]
 *   }
 *
 * - Patterns describe the path from the folder containing the json file down to the book folder.
 * - Patterns are tried in order, first match wins.
 * - The nearest json file is tried first, then each parent folder's json file up to (and including)
 *   the library folder. The lookup never goes above the library folder.
 * - If nothing matches (or no json file exists) the built-in folder parsing is used.
 *
 * Pattern syntax (segments separated by "/", a trailing "/" is optional):
 *   **         zero or more folders (whole segment only)
 *   *          exactly one folder, ignored (whole segment only)
 *   {title} {subtitle} {author} {series} {narrator}  free text
 *   {sequence} (alias {seq})  number e.g. 1, 03, 3.5
 *   {year}     4 digits
 *   {asin}     10 uppercase letters/digits
 *   {ignore}   free text that is discarded (may be used multiple times)
 * Literal text between tags is matched case-insensitively and any run of whitespace matches one or more spaces.
 *
 * Optional grouping keys (each inherited from the nearest config file that sets it, defaults = built-in behavior):
 *   "subfolders": "merge" | "split"
 *       A folder with its own media files AND media subfolders is one book ("merge", default)
 *       or each subfolder is its own book ("split").
 *   "looseFiles": "separate" | "ignore"
 *       With "split": the folder's own media files are their own library item ("separate", default) or left out ("ignore").
 *   "partFolderPatterns": ["{ignore} ({part} of {ignore})", "part {part}"]
 *       Folder names that are parts of the book in their parent folder. {part} sets the play order.
 *       The built-in "cd N" / "disc N" / "disk N" rule always applies.
 */

const CONFIG_FILENAME = 'mediaFolderStructure.json'

/** Default config reproduces the built-in parsing exactly ({author}/{series}/{title} from the bottom up) */
const DEFAULT_CONFIG = {
  version: 1,
  patterns: ['**/{author}/{series}/{title}', '**/{author}/{title}', '**/{title}']
}

// Free text tags are lazy: each takes the shortest text that still lets the rest of the folder name match.
// With several " - " separators the first tag stops at the first one, e.g. "{series} - {ignore}" on
// "Iron Druid Chronicles - Urban Fantasy, Science Fiction" gives series "Iron Druid Chronicles".
// Changing this to a greedy "(.+)" would move every split to the LAST separator.
const FREE_TEXT = '(.+?)'
const TOKEN_REGEX = {
  title: FREE_TEXT,
  subtitle: FREE_TEXT,
  author: FREE_TEXT,
  series: FREE_TEXT,
  narrator: FREE_TEXT,
  ignore: FREE_TEXT,
  sequence: '(\\d{1,4}(?:\\.\\d{1,3})?)',
  year: '(\\d{4})',
  asin: '([A-Za-z0-9]{10})',
  part: '(\\d{1,3})'
}
const TOKEN_ALIASES = {
  seq: 'sequence'
}

/** Built-in part folder rule, always applied: a folder named exactly "cd 1", "disc 2", "disk 3" */
const LEGACY_PART_FOLDER_REGEX = /^(cd|dis[ck])\s*\d{1,3}$/i

const CONFIG_KEYS = ['version', 'patterns', 'subfolders', 'looseFiles', 'partFolderPatterns']
const SUBFOLDERS_VALUES = ['merge', 'split']
const LOOSE_FILES_VALUES = ['separate', 'ignore']

/**
 * Grouping options resolved for a folder
 * @typedef GroupingOptions
 * @property {'merge'|'split'} subfolders what to do with a folder that has its own media files AND media subfolders
 * @property {'separate'|'ignore'} looseFiles with "split", what to do with the folder's own media files
 * @property {CompiledSegment[]} partFolderPatterns folder names that are parts of the book in their parent folder
 */
const DEFAULT_GROUPING_OPTIONS = Object.freeze({ subfolders: 'merge', looseFiles: 'separate', partFolderPatterns: [] })

/**
 * @typedef CompiledSegment
 * @property {'any'|'one'|'match'} type
 * @property {RegExp} [regex]
 * @property {string[]} [names] capture group token names in order
 *
 * @typedef CompiledPattern
 * @property {string} source
 * @property {CompiledSegment[]} segments
 *
 * @typedef {Object<string,string>} FolderStructureCaptures token name -> captured value
 */

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Literal text: escaped, whitespace runs match 1+ whitespace
 * e.g. " - " becomes "\s+-\s+", so "04 -  Mistborn" (double space) still matches "{sequence} - {title}"
 * @param {string} literal
 */
function literalToRegex(literal) {
  return literal
    .split(/\s+/)
    .map((part) => escapeRegex(part))
    .join('\\s+')
}

/**
 * Compile a single folder segment like "{sequence} - {title} ({year})"
 * @param {string} segment
 * @returns {CompiledSegment}
 */
function compileSegment(segment) {
  if (segment === '**') return { type: 'any' }
  if (segment === '*') return { type: 'one' }
  if (segment.includes('**')) throw new Error(`"**" must be a whole folder segment, got "${segment}"`)

  const names = []
  let regexSrc = ''
  let lastIndex = 0
  const tokenRegex = /\{([^{}]*)\}/g
  let match
  while ((match = tokenRegex.exec(segment)) !== null) {
    const literal = segment.slice(lastIndex, match.index)
    if (/[{}]/.test(literal)) throw new Error(`Unbalanced braces in "${segment}"`)
    regexSrc += literalToRegex(literal)

    let tokenName = match[1].trim().toLowerCase()
    tokenName = TOKEN_ALIASES[tokenName] || tokenName
    if (!TOKEN_REGEX[tokenName]) throw new Error(`Unknown tag "{${match[1]}}"`)
    regexSrc += TOKEN_REGEX[tokenName]
    names.push(tokenName)
    lastIndex = tokenRegex.lastIndex
  }
  const trailing = segment.slice(lastIndex)
  if (/[{}]/.test(trailing)) throw new Error(`Unbalanced braces in "${segment}"`)
  regexSrc += literalToRegex(trailing)

  // Anchored so the whole folder name must match. Surrounding whitespace is allowed for folder names with stray
  // leading/trailing spaces. 'i': literal text is case-insensitive ("Part 1" matches "part {part}")
  return { type: 'match', regex: new RegExp(`^\\s*${regexSrc}\\s*$`, 'i'), names }
}

/**
 * @param {string} pattern
 * @returns {CompiledPattern}
 */
function compilePattern(pattern) {
  if (typeof pattern !== 'string' || !pattern.trim()) throw new Error('Pattern must be a non-empty string')

  const trimmed = pattern.trim().replace(/^\/+/, '').replace(/\/+$/, '')
  const rawSegments = trimmed.split('/')
  if (rawSegments.some((s) => !s.trim())) throw new Error(`Empty folder segment in pattern "${pattern}"`)

  const segments = rawSegments.map((s) => compileSegment(s.trim()))
  if (segments[segments.length - 1].type !== 'match') throw new Error(`Pattern "${pattern}" must end with the book folder, not "*" or "**"`)

  const allNames = segments.flatMap((s) => s.names || [])
  if (allNames.includes('part')) throw new Error(`{part} can only be used in "partFolderPatterns", not in pattern "${pattern}"`)
  const counts = {}
  for (const name of allNames) counts[name] = (counts[name] || 0) + 1
  if (counts.title !== 1) throw new Error(`Pattern "${pattern}" must contain {title} exactly once`)
  for (const name in counts) {
    if (name !== 'ignore' && counts[name] > 1) throw new Error(`Pattern "${pattern}" uses {${name}} more than once`)
  }

  return { source: pattern, segments }
}

/**
 * Compile a part folder pattern, a single folder name e.g. "{ignore} ({part} of {ignore})"
 * @param {string} pattern
 * @returns {CompiledSegment & { source: string }}
 */
function compilePartFolderPattern(pattern) {
  if (typeof pattern !== 'string' || !pattern.trim()) throw new Error('Part folder pattern must be a non-empty string')
  if (pattern.includes('/')) throw new Error(`Part folder pattern "${pattern}" must be a single folder name (no "/")`)
  const segment = compileSegment(pattern.trim())
  if (segment.type !== 'match') throw new Error(`Part folder pattern "${pattern}" cannot be "*" or "**"`)
  if (segment.names.filter((n) => n === 'part').length !== 1) throw new Error(`Part folder pattern "${pattern}" must contain {part} exactly once`)
  const otherTag = segment.names.find((n) => n !== 'part' && n !== 'ignore')
  if (otherTag) throw new Error(`Part folder pattern "${pattern}" can only use {part} and {ignore}, not {${otherTag}}`)
  return { ...segment, source: pattern }
}

/**
 * @typedef ParsedConfig
 * @property {CompiledPattern[]|null} patterns null when the file has no "patterns"
 * @property {'merge'|'split'} [subfolders]
 * @property {'separate'|'ignore'} [looseFiles]
 * @property {CompiledSegment[]} [partFolderPatterns]
 * @property {string[]} warnings
 */

/**
 * Parse and validate the content of a mediaFolderStructure.json file
 * @param {string} text
 * @returns {ParsedConfig}
 */
function parseConfig(text) {
  const json = JSON.parse(text)
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('Expected a JSON object')

  /** @type {ParsedConfig} */
  // patterns stays null when the key is missing: a file with only grouping keys is skipped when reading names.
  // "patterns": [] also falls through to the parent's patterns, but it counts as a checked file, so if nothing
  // matches anywhere the scan log gets a "No pattern matched" line.
  const config = { patterns: null, warnings: [] }
  for (const key of Object.keys(json)) {
    if (!CONFIG_KEYS.includes(key)) config.warnings.push(`Unknown key "${key}" ignored (valid keys: ${CONFIG_KEYS.join(', ')})`)
  }

  if (json.patterns !== undefined) {
    if (!Array.isArray(json.patterns)) throw new Error('"patterns" must be an array')
    config.patterns = json.patterns.map((p) => compilePattern(p))
  }
  if (json.subfolders !== undefined) {
    if (!SUBFOLDERS_VALUES.includes(json.subfolders)) throw new Error(`"subfolders" must be one of ${SUBFOLDERS_VALUES.map((v) => `"${v}"`).join(', ')}`)
    config.subfolders = json.subfolders
  }
  if (json.looseFiles !== undefined) {
    if (!LOOSE_FILES_VALUES.includes(json.looseFiles)) throw new Error(`"looseFiles" must be one of ${LOOSE_FILES_VALUES.map((v) => `"${v}"`).join(', ')}`)
    config.looseFiles = json.looseFiles
  }
  if (json.partFolderPatterns !== undefined) {
    if (!Array.isArray(json.partFolderPatterns)) throw new Error('"partFolderPatterns" must be an array')
    config.partFolderPatterns = json.partFolderPatterns.map((p) => compilePartFolderPattern(p))
  }
  return config
}

/**
 * Get the part number if a folder name is a part folder.
 * The built-in "cd N" / "disc N" / "disk N" rule always applies.
 *
 * @param {string} folderName
 * @param {CompiledSegment[]} [partFolderPatterns]
 * @returns {number|null}
 */
function getPartNumber(folderName, partFolderPatterns = []) {
  if (!folderName) return null
  if (LEGACY_PART_FOLDER_REGEX.test(folderName)) return Number(folderName.replace(/^(cd|dis[ck])\s*/i, ''))
  for (const pattern of partFolderPatterns || []) {
    const m = pattern.regex.exec(folderName)
    if (m) return Number(m[pattern.names.indexOf('part') + 1])
  }
  return null
}

/**
 * @param {CompiledSegment[]} segments
 * @param {string[]} pathParts
 * @returns {FolderStructureCaptures|null}
 */
function matchSegments(segments, pathParts) {
  const recurse = (pi, si, captures) => {
    if (pi === segments.length) return si === pathParts.length ? captures : null
    const segment = segments[pi]

    if (segment.type === 'any') {
      // "**": try swallowing 0 folders, then 1, 2, ... until the rest of the pattern matches the rest of the path.
      // Because later segments must reach the end of the path exactly, this backtracks until a split fits,
      // so "**/{series}/{title}" always takes the last two folders as series and title.
      for (let k = si; k <= pathParts.length; k++) {
        const result = recurse(pi + 1, k, captures)
        if (result) return result
      }
      return null
    }
    if (si >= pathParts.length) return null
    if (segment.type === 'one') return recurse(pi + 1, si + 1, captures)

    const m = segment.regex.exec(pathParts[si])
    if (!m) return null
    const newCaptures = { ...captures }
    for (let i = 0; i < segment.names.length; i++) {
      const name = segment.names[i]
      if (name === 'ignore') continue
      const value = (m[i + 1] || '').trim()
      // A tag that captures only whitespace fails the pattern, e.g. "RPG Stress Test (2022) -" has no author
      // after the dash, so it does not match "{title} ({year}) - {author}" and the next pattern is tried
      if (!value) return null
      // The regex is case-insensitive, so enforce upper case here: an ordinary 10 letter word is not an ASIN
      if (name === 'asin' && !/^[A-Z0-9]{10}$/.test(value)) return null
      newCaptures[name] = value
    }
    return recurse(pi + 1, si + 1, newCaptures)
  }
  return recurse(0, 0, {})
}

/**
 * @param {CompiledPattern[]} patterns
 * @param {string} relPath posix path from the config folder to the book folder
 * @returns {{ pattern: CompiledPattern, captures: FolderStructureCaptures }|null}
 */
function matchPatterns(patterns, relPath) {
  const pathParts = relPath.split('/').filter((p) => !!p)
  if (!pathParts.length) return null
  for (const pattern of patterns) {
    const captures = matchSegments(pattern.segments, pathParts)
    if (captures) return { pattern, captures }
  }
  return null
}

/**
 * Find the config filename in a directory (case-insensitive)
 * @param {string} dirPath
 * @returns {Promise<string|null>} full path of the config file
 */
async function findConfigFile(dirPath) {
  let entries
  try {
    entries = await fsPromises.readdir(dirPath, { withFileTypes: true })
  } catch {
    return null
  }
  const target = CONFIG_FILENAME.toLowerCase()
  const entry = entries.find((e) => e.isFile() && e.name.toLowerCase() === target)
  return entry ? Path.posix.join(dirPath, entry.name) : null
}

/**
 * Load the compiled config for a directory. Invalid files are logged and treated as missing.
 * @param {string} dirPath
 * @param {Map<string, {filePath:string, patterns:CompiledPattern[]}|null>} cache
 * @param {Function} [log] (level: 'info'|'warn'|'error', message) => void
 */
async function loadConfigForDir(dirPath, cache, log) {
  if (cache.has(dirPath)) return cache.get(dirPath)

  let config = null
  const filePath = await findConfigFile(dirPath)
  if (filePath) {
    try {
      const text = await fsPromises.readFile(filePath, 'utf8')
      config = { filePath, ...parseConfig(text) }
      for (const warning of config.warnings) log?.('warn', `[MediaFolderStructure] "${filePath}": ${warning}`)
    } catch (error) {
      log?.('error', `[MediaFolderStructure] Invalid "${filePath}", ignoring it: ${error.message}`)
      config = null
    }
  }
  cache.set(dirPath, config)
  return config
}

/**
 * Resolve folder structure captures for a book folder.
 * Checks config files from the nearest parent folder up to the library folder.
 *
 * @param {string} libraryFolderPath posix
 * @param {string} relPath posix path of the book folder relative to the library folder
 * @param {Object} [options]
 * @param {Map} [options.cache] config cache, share between items in one scan
 * @param {Function} [options.log] (level, message) => void
 * @returns {Promise<{ captures: FolderStructureCaptures, configFilePath: string, pattern: string }|null>}
 */
async function resolveFolderStructure(libraryFolderPath, relPath, options = {}) {
  const cache = options.cache || new Map()
  const log = options.log
  const parts = relPath.split('/').filter((p) => !!p)

  let configsChecked = 0
  // Ancestors of the book folder, nearest first. The book folder itself is not checked.
  for (let depth = parts.length - 1; depth >= 0; depth--) {
    const configDir = Path.posix.join(libraryFolderPath, ...parts.slice(0, depth))
    const config = await loadConfigForDir(configDir, cache, log)
    // No file, an invalid file, or a file with only grouping keys: try the next folder up
    if (!config?.patterns) continue
    configsChecked++

    const result = matchPatterns(config.patterns, parts.slice(depth).join('/'))
    if (result) {
      return { captures: result.captures, configFilePath: config.filePath, pattern: result.pattern.source }
    }
  }

  if (configsChecked) {
    log?.('info', `[MediaFolderStructure] No pattern matched "${relPath}" in ${configsChecked} ${CONFIG_FILENAME} file(s), using built-in folder parsing`)
  }
  return null
}

/**
 * @typedef GroupingResolver
 * @property {boolean} hasGroupingConfig true if any loaded config sets subfolders, looseFiles or partFolderPatterns
 * @property {(dirRelPath: string) => GroupingOptions} getOptions options for a folder (relative to the library folder)
 */

/**
 * Load the configs needed to group files into library items.
 * Each option comes from the nearest config file that sets it, looking at the folder itself and then its parents
 * up to the library folder. Options not set anywhere use the built-in defaults (today's behavior).
 *
 * @param {string} libraryFolderPath posix
 * @param {string[]} dirRelPaths folders (relative to the library folder) that will be asked about
 * @param {Object} [options]
 * @param {Map} [options.cache] config cache, share with resolveFolderStructure in one scan
 * @param {Function} [options.log] (level, message) => void
 * @param {import('./fileUtils').FilePathItem[]} [options.fileItems] the FULL file listing of the library folder.
 *   When given, folders without a config file in the listing are not read from disk.
 * @returns {Promise<GroupingResolver>}
 */
async function createGroupingResolver(libraryFolderPath, dirRelPaths, options = {}) {
  const cache = options.cache || new Map()
  const log = options.log
  const absDir = (rel) => Path.posix.join(libraryFolderPath, ...rel.split('/').filter((p) => !!p))

  let knownConfigDirs = null
  if (options.fileItems) {
    const configName = CONFIG_FILENAME.toLowerCase()
    knownConfigDirs = new Set(options.fileItems.filter((i) => i.name?.toLowerCase() === configName).map((i) => i.reldirpath || ''))
  }

  // Every requested folder and all of its parents
  const allDirs = new Set([''])
  for (const dir of dirRelPaths) {
    const parts = (dir || '').split('/').filter((p) => !!p)
    for (let i = 1; i <= parts.length; i++) allDirs.add(parts.slice(0, i).join('/'))
  }

  /** @type {Map<string, ParsedConfig>} */
  const configsByRelDir = new Map()
  for (const rel of allDirs) {
    const dirPath = absDir(rel)
    // The full file listing shows this folder has no config file: cache "none" so loadConfigForDir
    // does not read the folder from disk (saves one readdir per folder on large libraries)
    if (knownConfigDirs && !knownConfigDirs.has(rel) && !cache.has(dirPath)) cache.set(dirPath, null)
    const config = await loadConfigForDir(dirPath, cache, log)
    if (config) configsByRelDir.set(rel, config)
  }

  const groupingKeys = ['subfolders', 'looseFiles', 'partFolderPatterns']
  const hasGroupingConfig = [...configsByRelDir.values()].some((c) => groupingKeys.some((k) => c[k] !== undefined))

  const memo = new Map()
  const getOptions = (dirRelPath) => {
    const rel = dirRelPath || ''
    if (memo.has(rel)) return memo.get(rel)
    const parts = rel.split('/').filter((p) => !!p)
    const resolved = {}
    for (let i = parts.length; i >= 0; i--) {
      const config = configsByRelDir.get(parts.slice(0, i).join('/'))
      if (!config) continue
      for (const key of groupingKeys) {
        if (resolved[key] === undefined && config[key] !== undefined) resolved[key] = config[key]
      }
    }
    const result = { ...DEFAULT_GROUPING_OPTIONS, ...resolved }
    memo.set(rel, result)
    return result
  }

  return { hasGroupingConfig, getOptions }
}

/**
 * Create the default config file in the library folder if none exists.
 * Failure (e.g. read-only media) is not an error, the built-in parsing is used.
 *
 * @param {string} libraryFolderPath
 * @returns {Promise<'exists'|'created'|'failed'>}
 */
async function ensureDefaultConfig(libraryFolderPath) {
  if (await findConfigFile(libraryFolderPath)) return 'exists'

  const filePath = Path.posix.join(libraryFolderPath, CONFIG_FILENAME)
  try {
    // 'wx' = create only, fail if the file exists. A user's file is never overwritten,
    // even if another scan created one between the check above and this write
    await fsPromises.writeFile(filePath, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n', { flag: 'wx' })
    Logger.info(`[MediaFolderStructure] Created default "${filePath}"`)
    return 'created'
  } catch (error) {
    if (error.code === 'EEXIST') return 'exists'
    Logger.warn(`[MediaFolderStructure] Unable to create default "${filePath}" (${error.code || error.message}), using built-in folder parsing`)
    return 'failed'
  }
}

/**
 * Find config files that were added, changed or deleted since the previous scan.
 * Books below a changed config folder must have their metadata read again, even when their own files did not change.
 *
 * @param {string} libraryFolderPath posix
 * @param {{relDir: string, filePath: string, mtimeMs: number}[]} configFiles config files found now in this library folder
 * @param {Object<string, number>} previousMtimes filePath -> mtimeMs saved after the previous scan (any library folder)
 * @param {string[]} [ignorePaths] config files to not report as changed (e.g. the default config created by this scan)
 * @returns {{ changedDirs: string[], mtimes: Object<string, number> }} changedDirs relative to the library folder ('' = root),
 *   mtimes to save for this library folder
 */
function getChangedConfigDirs(libraryFolderPath, configFiles, previousMtimes = {}, ignorePaths = []) {
  const prefix = libraryFolderPath.endsWith('/') ? libraryFolderPath : libraryFolderPath + '/'
  const changedDirs = new Set()
  const mtimes = {}
  for (const { relDir, filePath, mtimeMs } of configFiles) {
    mtimes[filePath] = mtimeMs
    if (previousMtimes[filePath] !== mtimeMs && !ignorePaths.includes(filePath)) changedDirs.add(relDir || '')
  }
  // Deleted config files
  for (const filePath of Object.keys(previousMtimes)) {
    if (!filePath.startsWith(prefix) || mtimes[filePath] !== undefined) continue
    const relDir = Path.posix.dirname(filePath.slice(prefix.length))
    changedDirs.add(relDir === '.' ? '' : relDir)
  }
  return { changedDirs: [...changedDirs], mtimes }
}

/**
 * @param {string[]} changedDirs from getChangedConfigDirs
 * @param {string} relPath library item path relative to the library folder
 * @returns {boolean} true if the item is in (or below) a folder whose config changed
 */
function isAffectedByConfigChange(changedDirs, relPath) {
  return changedDirs.some((dir) => dir === '' || relPath === dir || relPath.startsWith(dir + '/'))
}

module.exports = {
  CONFIG_FILENAME,
  getChangedConfigDirs,
  isAffectedByConfigChange,
  DEFAULT_CONFIG,
  DEFAULT_GROUPING_OPTIONS,
  compilePattern,
  compilePartFolderPattern,
  parseConfig,
  matchPatterns,
  getPartNumber,
  findConfigFile,
  resolveFolderStructure,
  createGroupingResolver,
  ensureDefaultConfig
}
