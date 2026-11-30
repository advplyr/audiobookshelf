const axios = require('axios')
const Path = require('path')
const { compose, Transform } = require('stream')
const { pipeline } = require('stream/promises')
const { createUnzip } = require('node:zlib')
const ssrfFilter = require('ssrf-req-filter')
const exec = require('child_process').exec
const fs = require('../libs/fsExtra')
const rra = require('../libs/recursiveReaddirAsync')
const Logger = require('../Logger')
const { AudioMimeType } = require('./constants')

/**
 * Make sure folder separator is POSIX for Windows file paths. e.g. "C:\Users\Abs" becomes "C:/Users/Abs"
 *
 * @param {String} path - Ugly file path
 * @return {String} Pretty posix file path
 */
const filePathToPOSIX = (path) => {
  if (!global.isWin || !path) return path
  return path.startsWith('\\\\') ? '\\\\' + path.slice(2).replace(/\\/g, '/') : path.replace(/\\/g, '/')
}
module.exports.filePathToPOSIX = filePathToPOSIX

/**
 * Check path is a child of or equal to another path
 *
 * @param {string} parentPath
 * @param {string} childPath
 * @returns {boolean}
 */
function isSameOrSubPath(parentPath, childPath) {
  parentPath = filePathToPOSIX(parentPath)
  childPath = filePathToPOSIX(childPath)
  if (parentPath === childPath) return true
  const relativePath = Path.relative(parentPath, childPath)
  return (
    relativePath === '' || // Same path (e.g. parentPath = '/a/b/', childPath = '/a/b')
    (!relativePath.startsWith('..') && !Path.isAbsolute(relativePath)) // Sub path
  )
}
module.exports.isSameOrSubPath = isSameOrSubPath

function getFileStat(path) {
  try {
    return fs.stat(path)
  } catch (err) {
    Logger.error('[fileUtils] Failed to stat', err)
    return null
  }
}

async function getFileTimestampsWithIno(path) {
  try {
    var stat = await fs.stat(path, { bigint: true })
    return {
      size: Number(stat.size),
      mtimeMs: Number(stat.mtimeMs),
      ctimeMs: Number(stat.ctimeMs),
      birthtimeMs: Number(stat.birthtimeMs),
      ino: String(stat.ino)
    }
  } catch (err) {
    Logger.error(`[fileUtils] Failed to getFileTimestampsWithIno for path "${path}"`, err)
    return false
  }
}
module.exports.getFileTimestampsWithIno = getFileTimestampsWithIno

/**
 * Get file size
 *
 * @param {string} path
 * @returns {Promise<number>}
 */
module.exports.getFileSize = async (path) => {
  return (await getFileStat(path))?.size || 0
}

/**
 * Get file mtimeMs
 *
 * @param {string} path
 * @returns {Promise<number>} epoch timestamp
 */
module.exports.getFileMTimeMs = async (path) => {
  try {
    return (await getFileStat(path))?.mtimeMs || 0
  } catch (err) {
    Logger.error(`[fileUtils] Failed to getFileMtimeMs`, err)
    return 0
  }
}

/**
 *
 * @param {string} filepath
 * @returns {boolean}
 */
async function checkPathIsFile(filepath) {
  try {
    const stat = await fs.stat(filepath)
    return stat.isFile()
  } catch (err) {
    return false
  }
}
module.exports.checkPathIsFile = checkPathIsFile

function getIno(path) {
  return fs
    .stat(path, { bigint: true })
    .then((data) => String(data.ino))
    .catch((err) => {
      Logger.warn(`[Utils] Failed to get ino for path "${path}"`, err)
      return null
    })
}
module.exports.getIno = getIno

/**
 * Read contents of file
 * @param {string} path
 * @returns {string}
 */
async function readTextFile(path) {
  try {
    var data = await fs.readFile(path)
    return String(data)
  } catch (error) {
    Logger.error(`[FileUtils] ReadTextFile error ${error}`)
    return ''
  }
}
module.exports.readTextFile = readTextFile

/**
 * Check if file or directory should be ignored. Returns a string of the reason to ignore, or null if not ignored
 *
 * @param {string} path
 * @returns {string}
 */
module.exports.shouldIgnoreFile = (path) => {
  // Check if directory or file name starts with "."
  if (Path.basename(path).startsWith('.')) {
    return 'dotfile'
  }
  if (path.split('/').find((p) => p.startsWith('.'))) {
    return 'dotpath'
  }

  // If these strings exist anywhere in the filename or directory name, ignore. Vendor specific hidden directories
  const includeAnywhereIgnore = ['@eaDir']
  const filteredInclude = includeAnywhereIgnore.filter((str) => path.includes(str))
  if (filteredInclude.length) {
    return `${filteredInclude[0]} directory`
  }

  const extensionIgnores = ['.part', '.tmp', '.crdownload', '.download', '.bak', '.old', '.temp', '.tempfile', '.tempfile~']

  // Check extension
  if (extensionIgnores.includes(Path.extname(path).toLowerCase())) {
    // Return the extension that is ignored
    return `${Path.extname(path)} file`
  }

  // Should not ignore this file or directory
  return null
}

/**
 * @typedef FilePathItem
 * @property {string} name - file name e.g. "audiofile.m4b"
 * @property {string} path - fullpath excluding folder e.g. "Author/Book/audiofile.m4b"
 * @property {string} reldirpath - path excluding file name e.g. "Author/Book"
 * @property {string} fullpath - full path e.g. "/audiobooks/Author/Book/audiofile.m4b"
 * @property {string} extension - file extension e.g. ".m4b"
 * @property {number} deep - depth of file in directory (0 is file in folder root)
 */

/**
 * Get array of files inside dir
 * @param {string} path
 * @param {string} [relPathToReplace]
 * @returns {FilePathItem[]}
 */
module.exports.recurseFiles = async (path, relPathToReplace = null) => {
  path = filePathToPOSIX(path)
  if (!path.endsWith('/')) path = path + '/'

  if (relPathToReplace) {
    relPathToReplace = filePathToPOSIX(relPathToReplace)
    if (!relPathToReplace.endsWith('/')) relPathToReplace += '/'
  } else {
    relPathToReplace = path
  }

  const options = {
    mode: rra.LIST,
    recursive: true,
    stats: false,
    ignoreFolders: true,
    extensions: true,
    deep: true,
    realPath: true,
    normalizePath: false
  }
  let list = await rra.list(path, options)
  if (list.error) {
    Logger.error('[fileUtils] Recurse files error', list.error)
    return []
  }

  const directoriesToIgnore = []

  list = list
    .filter((item) => {
      if (item.error) {
        Logger.error(`[fileUtils] Recurse files file "${item.fullname}" has error`, item.error)
        return false
      }

      item.fullname = filePathToPOSIX(item.fullname)
      item.path = filePathToPOSIX(item.path)
      const relpath = item.fullname.replace(relPathToReplace, '')
      let reldirname = Path.dirname(relpath)
      if (reldirname === '.') reldirname = ''
      const dirname = Path.dirname(item.fullname)

      // Directory has a file named ".ignore" flag directory and ignore
      if (item.name === '.ignore' && reldirname && reldirname !== '.' && !directoriesToIgnore.includes(dirname)) {
        Logger.debug(`[fileUtils] .ignore found - ignoring directory "${reldirname}"`)
        directoriesToIgnore.push(dirname)
        return false
      }

      // Check for ignored extensions or directories
      const shouldIgnore = this.shouldIgnoreFile(relpath)
      if (shouldIgnore) {
        Logger.debug(`[fileUtils] Ignoring ${shouldIgnore} - "${relpath}"`)
        return false
      }

      return true
    })
    .filter((item) => {
      // Filter out items in ignore directories
      if (directoriesToIgnore.some((dir) => item.fullname.startsWith(dir + '/'))) {
        Logger.debug(`[fileUtils] Ignoring path in dir with .ignore "${item.fullname}"`)
        return false
      }
      return true
    })
    .map((item) => {
      var isInRoot = item.path + '/' === relPathToReplace
      return {
        name: item.name,
        path: item.fullname.replace(relPathToReplace, ''),
        reldirpath: isInRoot ? '' : item.path.replace(relPathToReplace, ''),
        fullpath: item.fullname,
        extension: item.extension,
        deep: item.deep
      }
    })

  // Sort from least deep to most
  list.sort((a, b) => a.deep - b.deep)

  return list
}

/**
 *
 * @param {import('../Watcher').PendingFileUpdate} fileUpdate
 * @returns {FilePathItem}
 */
module.exports.getFilePathItemFromFileUpdate = (fileUpdate) => {
  let relPath = fileUpdate.relPath
  if (relPath.startsWith('/')) relPath = relPath.slice(1)

  const dirname = Path.dirname(relPath)
  return {
    name: Path.basename(relPath),
    path: relPath,
    reldirpath: dirname === '.' ? '' : dirname,
    fullpath: fileUpdate.path,
    extension: Path.extname(relPath),
    deep: relPath.split('/').length - 1
  }
}

/**
 * Get the finite podcast progress timeout.
 *
 * @returns {number}
 */
function getPodcastDownloadIdleTimeout() {
  const configuredTimeout = Number(global.PodcastDownloadTimeout)

  // use the configured positive timeout
  if (Number.isFinite(configuredTimeout) && configuredTimeout > 0) {
    return configuredTimeout
  }

  return 30000
}
module.exports.getPodcastDownloadIdleTimeout = getPodcastDownloadIdleTimeout

/**
 * Couple a response body to its destination and close both on failure.
 *
 * @param {import('stream').Readable} source
 * @param {import('stream').Writable} destination
 * @param {{ idleTimeout?: number, onProgress?: (chunk: Buffer) => void }} [options]
 * @returns {Promise<void>}
 */
async function pipelineDownloadStream(source, destination, { idleTimeout = 0, onProgress = null } = {}) {
  let errorOrigin = null
  let idleTimer = null

  // remember the first failing side
  const setErrorOrigin = (origin) => {
    // keep the original failure owner
    if (!errorOrigin) {
      errorOrigin = origin
    }
  }

  // classify source errors before pipeline tears down the sink
  const onSourceError = () => setErrorOrigin('source')
  // classify premature source closure
  const onSourceClose = () => {
    // an incomplete readable closed first
    if (!source.readableEnded) {
      setErrorOrigin('source')
    }
  }
  // stop watching the network after the entire response has arrived
  const onSourceEnd = () => clearTimeout(idleTimer)
  // classify sink errors before pipeline tears down the source
  const onDestinationError = () => setErrorOrigin('destination')
  // classify premature sink closure
  const onDestinationClose = () => {
    // an incomplete writable closed first
    if (!destination.writableFinished) {
      setErrorOrigin('destination')
    }
  }

  source.on('error', onSourceError)
  source.on('close', onSourceClose)
  source.on('end', onSourceEnd)
  destination.on('error', onDestinationError)
  destination.on('close', onDestinationClose)

  // restart the no-progress timer
  const resetIdleTimer = () => {
    // skip watchdogs for generic downloads
    if (!(idleTimeout > 0)) {
      return
    }

    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      const error = new Error(`Podcast download made no progress for ${idleTimeout}ms`)
      error.code = 'PODCAST_DOWNLOAD_IDLE'
      setErrorOrigin('source')
      source.destroy(error)
    }, idleTimeout)
  }

  const progress = new Transform({
    // track chunks without putting the source into flowing mode early
    transform(chunk, encoding, callback) {
      resetIdleTimer()

      // report progress when requested
      try {
        onProgress?.(chunk)
        callback(null, chunk)
      } catch (error) {
        callback(error)
      }
    }
  })

  resetIdleTimer()

  try {
    await pipeline(source, progress, destination)
  } catch (error) {
    // source failures are safe candidates for manager-level retry
    if (errorOrigin === 'source' || error.code === 'PODCAST_DOWNLOAD_IDLE') {
      error.podcastDownloadRetryable = true
    } else {
      error.podcastDownloadRetryable = false
    }
    throw error
  } finally {
    clearTimeout(idleTimer)
    source.removeListener('error', onSourceError)
    source.removeListener('close', onSourceClose)
    source.removeListener('end', onSourceEnd)
    destination.removeListener('error', onDestinationError)
    destination.removeListener('close', onDestinationClose)
  }
}
module.exports.pipelineDownloadStream = pipelineDownloadStream

// close an unused response before the caller can start another transfer
async function destroyResponseBody(body) {
  // ignore non-stream responses and completed teardown
  if (!body?.destroy || body.closed) return

  await new Promise((resolve) => {
    // absorb disposal errors without replacing the original failure
    const ignoreError = () => {}
    body.on('error', ignoreError)
    // wait for actual resource closure
    body.once('close', () => {
      body.removeListener('error', ignoreError)
      resolve()
    })
    body.destroy()
  })
}

/**
 * decode supported encodings without losing the raw response lifecycle
 *
 * @param {{ data: import('stream').Readable, headers?: Object, status?: number }} response
 * @returns {import('stream').Readable}
 */
function getDownloadResponseBody(response) {
  const encoding = response.headers?.['content-encoding']
  // mirror axios decoding for responses that can contain a body
  if (response.status !== 204 && ['gzip', 'compress', 'deflate'].includes(encoding)) {
    return compose(response.data, createUnzip())
  }
  return response.data
}
module.exports.getDownloadResponseBody = getDownloadResponseBody

/**
 * Download file from web to local file system
 * Uses SSRF filter to prevent internal URLs
 *
 * @param {string} url
 * @param {string} filepath path to download the file to
 * @param {Function} [contentTypeFilter] validate content type before writing
 * @param {{ idleTimeout?: number }} [options]
 * @returns {Promise<void>}
 */
module.exports.downloadFile = async (url, filepath, contentTypeFilter = null, { idleTimeout = 0 } = {}) => {
  Logger.debug(`[fileUtils] Downloading file to ${filepath}`)

  let response
  try {
    response = await axios({
      url,
      method: 'GET',
      responseType: 'stream',
      decompress: false,
      headers: {
        'User-Agent': 'audiobookshelf (+https://audiobookshelf.org)'
      },
      timeout: 30000,
      httpAgent: global.DisableSsrfRequestFilter?.(url) ? null : ssrfFilter(url),
      httpsAgent: global.DisableSsrfRequestFilter?.(url) ? null : ssrfFilter(url)
    })
  } catch (error) {
    await destroyResponseBody(error.response?.data)
    Logger.error(`[fileUtils] Request failed for download "${filepath}" (${error.response?.status || error.code || 'unknown'})`)
    throw error
  }

  try {
    // reject invalid content before opening a destination
    if (contentTypeFilter && !contentTypeFilter(response.headers?.['content-type'])) {
      const error = new Error(`Invalid content type "${response.headers?.['content-type'] || ''}"`)
      error.podcastDownloadRetryable = false
      throw error
    }

    const totalSize = parseInt(response.headers['content-length'], 10)
    let downloadedSize = 0
    let lastProgress = 0
    const writer = fs.createWriteStream(filepath)

    await pipelineDownloadStream(getDownloadResponseBody(response), writer, {
      idleTimeout,
      // log progress from the pipeline-owned transform
      onProgress: (chunk) => {
        downloadedSize += chunk.length
        const progress = totalSize ? Math.round((downloadedSize / totalSize) * 100) : 0

        // log each five-percent boundary
        if (progress >= lastProgress + 5) {
          Logger.debug(`[fileUtils] File "${Path.basename(filepath)}" download progress: ${progress}% (${downloadedSize}/${totalSize} bytes)`)
          lastProgress = progress
        }
      }
    })
  } catch (error) {
    await destroyResponseBody(response.data)
    Logger.error(`[fileUtils] Failed to download file "${filepath}"`, error)
    throw error
  }
}

/**
 * Download image file from web to local file system
 * Response header must have content-type of image/ (excluding svg)
 *
 * @param {string} url
 * @param {string} filepath
 * @returns {Promise}
 */
module.exports.downloadImageFile = (url, filepath) => {
  const contentTypeFilter = (contentType) => {
    return contentType?.startsWith('image/') && contentType !== 'image/svg+xml'
  }
  return this.downloadFile(url, filepath, contentTypeFilter)
}

// preserve a requested basename suffix when shortening the filename
module.exports.sanitizeFilename = (filename, colonReplacement = ' - ', preservedSuffix = '') => {
  if (typeof filename !== 'string') {
    return false
  }

  // Normalize the string first to ensure consistent byte calculations
  filename = filename.normalize('NFC')

  // Most file systems use number of bytes for max filename
  //   to support most filesystems we will use max of 255 bytes in utf-16
  //   Ref: https://doc.owncloud.com/server/next/admin_manual/troubleshooting/path_filename_length.html
  //   Issue: https://github.com/advplyr/audiobookshelf/issues/1261
  const MAX_FILENAME_BYTES = 255

  const replacement = ''
  const illegalRe = /[\/\?<>\\:\*\|"]/g
  const controlRe = /[\x00-\x1f\x80-\x9f]/g
  const reservedRe = /^\.+$/
  const windowsReservedRe = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i
  const windowsTrailingRe = /[\. ]+$/
  const lineBreaks = /[\n\r]/g

  let sanitized = filename
    .replace(':', colonReplacement) // Replace first occurrence of a colon
    .replace(illegalRe, replacement)
    .replace(controlRe, replacement)
    .replace(reservedRe, replacement)
    .replace(lineBreaks, replacement)
    .replace(windowsReservedRe, replacement)
    .replace(windowsTrailingRe, replacement)
    .replace(/\s+/g, ' ') // Replace consecutive spaces with a single space

  // Check if basename is too many bytes
  const ext = Path.extname(sanitized) // separate out file extension
  const basename = Path.basename(sanitized, ext)
  const extByteLength = Buffer.byteLength(ext, 'utf16le')

  const basenameByteLength = Buffer.byteLength(basename, 'utf16le')
  if (basenameByteLength + extByteLength > MAX_FILENAME_BYTES) {
    const suffix = basename.endsWith(preservedSuffix) ? preservedSuffix : ''
    const prefix = basename.slice(0, basename.length - suffix.length)
    const maxPrefixBytes = MAX_FILENAME_BYTES - extByteLength - Buffer.byteLength(suffix, 'utf16le')
    Logger.debug(`[fileUtils] Filename "${filename}" is too long (${basenameByteLength + extByteLength} bytes), trimming filename prefix to ${maxPrefixBytes} bytes.`)

    let totalBytes = 0
    let trimmedBasename = ''

    // shorten only the prefix without splitting characters
    for (const char of prefix) {
      totalBytes += Buffer.byteLength(char, 'utf16le')
      // stop before consuming reserved bytes
      if (totalBytes > maxPrefixBytes) break
      trimmedBasename += char
    }

    sanitized = trimmedBasename.trim() + suffix + ext
  }

  if (filename !== sanitized) {
    Logger.debug(`[fileUtils] Sanitized filename "${filename}" to "${sanitized}" (${Buffer.byteLength(sanitized, 'utf16le')} bytes)`)
  }

  return sanitized
}

// Returns null if extname is not in our defined list of audio extnames
module.exports.getAudioMimeTypeFromExtname = (extname) => {
  if (!extname || !extname.length) return null
  const formatUpper = extname.slice(1).toUpperCase()
  if (AudioMimeType[formatUpper]) return AudioMimeType[formatUpper]
  return null
}

module.exports.removeFile = (path) => {
  if (!path) return false
  return fs
    .remove(path)
    .then(() => true)
    .catch((error) => {
      Logger.error(`[fileUtils] Failed remove file "${path}"`, error)
      return false
    })
}

module.exports.encodeUriPath = (path) => {
  const uri = new URL('/', 'file://')
  // we assign the path here to assure that URL control characters like # are
  // actually interpreted as part of the URL path
  uri.pathname = path
  return uri.pathname
}

/**
 * Check if directory is writable.
 * This method is necessary because fs.access(directory, fs.constants.W_OK) does not work on Windows
 *
 * @param {string} directory
 * @returns {Promise<boolean>}
 */
module.exports.isWritable = async (directory) => {
  try {
    const accessTestFile = Path.join(directory, 'accessTest')
    await fs.writeFile(accessTestFile, '')
    await fs.remove(accessTestFile)
    return true
  } catch (err) {
    Logger.info(`[fileUtils] Directory is not writable "${directory}"`, err)
    return false
  }
}

/**
 * Get Windows drives as array e.g. ["C:/", "F:/"]
 *
 * @returns {Promise<string[]>}
 */
module.exports.getWindowsDrives = async () => {
  if (!global.isWin) {
    return []
  }
  return new Promise((resolve, reject) => {
    exec('powershell -Command "(Get-PSDrive -PSProvider FileSystem).Name"', async (error, stdout, stderr) => {
      if (error) {
        reject(error)
        return
      }
      let drives = stdout
        ?.split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line)
      const validDrives = []
      for (const drive of drives) {
        let drivepath = drive + ':/'
        if (await fs.pathExists(drivepath)) {
          validDrives.push(drivepath)
        } else {
          Logger.error(`Invalid drive ${drivepath}`)
        }
      }
      resolve(validDrives)
    })
  })
}

/**
 * Get array of directory paths in a directory
 *
 * @param {string} dirPath
 * @param {number} level
 * @returns {Promise<{ path:string, dirname:string, level:number }[]>}
 */
module.exports.getDirectoriesInPath = async (dirPath, level) => {
  try {
    const paths = await fs.readdir(dirPath)
    let dirs = await Promise.all(
      paths.map(async (dirname) => {
        const fullPath = Path.join(dirPath, dirname)

        const lstat = await fs.lstat(fullPath).catch((error) => {
          Logger.debug(`Failed to lstat "${fullPath}"`, error)
          return null
        })
        if (!lstat?.isDirectory()) return null

        return {
          path: this.filePathToPOSIX(fullPath),
          dirname,
          level
        }
      })
    )
    dirs = dirs.filter((d) => d)
    return dirs
  } catch (error) {
    Logger.error('Failed to readdir', dirPath, error)
    return []
  }
}

/**
 * Copies a file from the source path to an existing destination path, preserving the destination's permissions.
 *
 * @param {string} srcPath - The path of the source file.
 * @param {string} destPath - The path of the existing destination file.
 * @returns {Promise<void>} A promise that resolves when the file has been successfully copied.
 * @throws {Error} If there is an error reading the source file or writing the destination file.
 */
async function copyToExisting(srcPath, destPath) {
  return new Promise((resolve, reject) => {
    // Create a readable stream from the source file
    const readStream = fs.createReadStream(srcPath)

    // Create a writable stream to the destination file
    const writeStream = fs.createWriteStream(destPath, { flags: 'w' })

    // Pipe the read stream to the write stream
    readStream.pipe(writeStream)

    // Handle the end of the stream
    writeStream.on('finish', () => {
      Logger.debug(`[copyToExisting] Successfully copied file from ${srcPath} to ${destPath}`)
      resolve()
    })

    // Handle errors
    readStream.on('error', (error) => {
      Logger.error(`[copyToExisting] Error reading from source file ${srcPath}: ${error.message}`)
      readStream.close()
      writeStream.close()
      reject(error)
    })

    writeStream.on('error', (error) => {
      Logger.error(`[copyToExisting] Error writing to destination file ${destPath}: ${error.message}`)
      readStream.close()
      writeStream.close()
      reject(error)
    })
  })
}
module.exports.copyToExisting = copyToExisting
