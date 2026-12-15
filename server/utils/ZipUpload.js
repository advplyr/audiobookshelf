const { once } = require('events')
const fs = require('fs')
const Path = require('path')
const { pipeline } = require('stream/promises')
const { promisify } = require('util')
const { crc32 } = require('zlib')
const StreamZip = require('../libs/nodeStreamZip')
const Logger = require('../Logger')
const { shouldIgnoreFile, sanitizeFilename } = require('./fileUtils')
const { SupportedAudioTypes, SupportedImageTypes, TextFileTypes, MetadataFileTypes } = require('./globals')
const { UploadError, UPLOAD_ERROR_CODE } = require('./uploadPath')

const MAX_ENTRIES = 4096
const MAX_BYTES = 16 * 1024 ** 3
const MAX_EXPANSION = 100
const sidecarTypes = [...SupportedImageTypes, ...TextFileTypes, ...MetadataFileTypes, 'pdf']

function invalidZip(message = 'Invalid or unsupported audiobook ZIP file') {
  return new UploadError(400, message, UPLOAD_ERROR_CODE.invalidZip)
}

// Keep disk errors for the normal upload error handler. Never send archive-supplied text.
function zipError(error) {
  return error instanceof UploadError || error.syscall ? error : invalidZip()
}

// The reader may replace the size from the local header and skip CRC verification
// for data descriptors. Check the streamed bytes against the original directory.
async function extractEntry(zip, entry, path, onChunk) {
  const { size, crc } = entry
  const stream = await promisify(zip.stream).call(zip, entry)
  async function* verify(source) {
    let bytes = 0
    let checksum = 0
    for await (const chunk of source) {
      bytes += chunk.length
      if (bytes > size) throw invalidZip()
      checksum = crc32(chunk, checksum)
      onChunk?.(chunk.length)
      yield chunk
    }
    if (bytes !== size || checksum !== crc) throw invalidZip()
  }
  await pipeline(stream, verify, fs.createWriteStream(path, { flags: 'wx' }))
}

/** One uploaded ZIP represents one book. Only flat, sanitized filenames reach the library. */
class ZipUpload {
  constructor(file) {
    this.zip = new StreamZip({ file: file.tempFilePath, storeEntries: false })
    this.maxBytes = Math.min(MAX_BYTES, file.size * MAX_EXPANSION)
    this.entries = []
    this.stagingDir = null
  }

  async readFiles() {
    let count = 0
    this.totalBytes = 0
    let hasAudio = false
    // Listen to individual entries so duplicate paths aren't lost in a name-keyed map.
    // StreamZip validates traversal, absolute paths and backslashes before this event.
    this.zip.on('entry', (entry) => {
      if (++count > MAX_ENTRIES) throw new UploadError(413, 'Too many entries in audiobook ZIP', UPLOAD_ERROR_CODE.zipTooLarge)
      if (entry.isDirectory) return
      if (entry.fnameLen > 4096 || entry.name.includes('\0')) throw invalidZip()
      const path = Path.posix.normalize(entry.name)
      if (shouldIgnoreFile(path) || path.split('/').includes('__MACOSX')) return
      const ext = Path.posix.extname(path).slice(1).toLowerCase()
      const audio = SupportedAudioTypes.includes(ext)
      if (!audio && !sidecarTypes.includes(ext)) return

      // Some writers omit the Unix file type. If present, allow only regular files.
      const fileType = (entry.attr >>> 16) & 0o170000
      if ((fileType && fileType !== 0o100000) || entry.encrypted || ![0, 8].includes(entry.method)) throw invalidZip()
      const name = sanitizeFilename(Path.posix.basename(path))
      if (!name || name.startsWith('.')) throw invalidZip('Invalid filename in audiobook ZIP')
      this.totalBytes += entry.size
      if (this.totalBytes > this.maxBytes) throw new UploadError(413, 'Audiobook ZIP expands to too much data', UPLOAD_ERROR_CODE.zipTooLarge)
      if (audio && entry.size) hasAudio = true
      this.entries.push({ name, entry })
    })
    try {
      await once(this.zip, 'ready')
    } catch (error) {
      throw zipError(error)
    }
    if (!hasAudio) throw invalidZip('ZIP file contains no supported audio tracks')

    return this.entries.map(({ name }, index) => ({
      name,
      mv: (target) => fs.promises.rename(Path.join(this.stagingDir, String(index)), target)
    }))
  }

  // Stage on the destination filesystem, hidden from the watcher. Verify the entire
  // book before moving any files, especially when replacing an existing track.
  async extract(outputDirectory, onProgress) {
    this.stagingDir = await fs.promises.mkdtemp(Path.join(outputDirectory, '.upload-'))
    let loaded = 0
    let lastUpdate = Date.now()
    const onChunk = (size) => {
      loaded += size
      const now = Date.now()
      // Limit socket traffic and reserve 100% for when every file has passed verification.
      if (now - lastUpdate < 200 || loaded === this.totalBytes) return
      lastUpdate = now
      onProgress(loaded, this.totalBytes)
    }
    try {
      onProgress?.(0, this.totalBytes)
      for (const [index, { entry }] of this.entries.entries()) {
        await extractEntry(this.zip, entry, Path.join(this.stagingDir, String(index)), onProgress && onChunk)
      }
      onProgress?.(loaded, this.totalBytes)
    } catch (error) {
      throw zipError(error)
    }
  }

  async close() {
    await promisify(this.zip.close).call(this.zip).catch((error) => Logger.error('[ZipUpload] Failed to close archive', error))
    if (this.stagingDir) {
      await fs.promises.rm(this.stagingDir, { recursive: true, force: true }).catch((error) => Logger.error('[ZipUpload] Failed to remove staged files', error))
    }
  }
}

module.exports = ZipUpload
