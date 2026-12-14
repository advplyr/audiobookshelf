const Path = require('path')
const { Response } = require('express')
const Logger = require('../Logger')
const archiver = require('../libs/archiver')

/**
 * Pipes an archiver instance to an Express response with full error/abort/cleanup handling.
 *
 * @param {Response} res
 * @param {string} filename
 * @param {(archive: ReturnType<typeof archiver>) => void} populateArchive
 * @returns {Promise<void>}
 */
function pipeArchiveToResponse(res, filename, populateArchive) {
  return new Promise((resolve, reject) => {
    if (res.destroyed || res.writableEnded) {
      return reject(new Error('Response stream already closed'))
    }

    // create a file to stream archive data to
    res.attachment(filename)

    const archive = archiver('zip', {
      zlib: { level: 0 } // Sets the compression level.
    })

    let settled = false

    const cleanup = () => {
      res.off('close', onClose)
      res.off('finish', onFinish)
      res.off('error', onResError)
    }

    const failArchive = (err) => {
      cleanup()
      if (typeof archive.unpipe === 'function') {
        archive.unpipe(res)
      }
      if (typeof archive.abort === 'function') {
        archive.abort()
      }
      if (typeof archive.destroy === 'function') {
        archive.destroy()
      }
      if (res.headersSent && !res.destroyed && typeof res.destroy === 'function') {
        res.destroy()
      }
      if (!settled) {
        settled = true
        reject(err)
      }
    }

    const onClose = () => {
      cleanup()
      if (!res.writableEnded) {
        if (typeof archive.unpipe === 'function') {
          archive.unpipe(res)
        }
        if (typeof archive.abort === 'function') {
          archive.abort()
        }
        if (typeof archive.destroy === 'function') {
          archive.destroy()
        }
        Logger.debug('[DownloadManager] Response closed before download finished; archive aborted.')
      } else {
        Logger.info(archive.pointer() + ' total bytes')
        Logger.debug('archiver has been finalized and the output file descriptor has closed.')
      }
      if (!settled) {
        settled = true
        resolve()
      }
    }

    const onFinish = () => {
      Logger.debug('Data has been drained')
    }

    const onResError = (err) => {
      Logger.error(`[DownloadManager] Response stream error: ${err.message}`)
      failArchive(err)
    }

    // listen for all archive data to be written
    // 'close' event is fired only when a file descriptor is involved
    res.on('close', onClose)

    // This event is fired when the data source is drained no matter what was the data source.
    res.on('finish', onFinish)
    res.on('error', onResError)

    // good practice to catch warnings (ie stat failures and other non-blocking errors)
    archive.on('warning', function (err) {
      if (err.code === 'ENOENT') {
        Logger.warn(`[DownloadManager] Archiver warning: ${err.message}`)
      } else {
        Logger.error(`[DownloadManager] Archiver error: ${err.message}`)
      }
      failArchive(err)
    })
    archive.on('error', function (err) {
      Logger.error(`[DownloadManager] Archiver error: ${err.message}`)
      failArchive(err)
    })

    // pipe archive data to the response
    archive.pipe(res)

    try {
      populateArchive(archive)
    } catch (err) {
      failArchive(err)
      return
    }

    if (!settled) {
      Promise.resolve(archive.finalize()).catch((err) => {
        Logger.error(`[DownloadManager] Archiver finalize error: ${err.message}`)
        failArchive(err)
      })
    }
  })
}

module.exports.zipDirectoryPipe = (path, filename, res) => {
  return pipeArchiveToResponse(res, filename, (archive) => {
    archive.directory(path, false)
  })
}

/**
 * Creates a zip archive containing multiple directories or files and streams it to the response.
 *
 * @param {{ path: string, isFile: boolean, name?: string }[]} pathObjects
 * @param {string} filename - Name of the zip file to be sent as attachment.
 * @param {Response} res - Response object to pipe the archive data to.
 * @returns {Promise<void>} - Promise that resolves when the zip operation completes.
 */
module.exports.zipDirectoriesPipe = (pathObjects, filename, res) => {
  return pipeArchiveToResponse(res, filename, (archive) => {
    // Add each path as a directory or file in the zip
    pathObjects.forEach((pathObject) => {
      const entryName = pathObject.name || Path.basename(pathObject.path)
      if (!pathObject.isFile) {
        // Add the directory to the archive with its name as the root folder
        archive.directory(pathObject.path, entryName)
      } else {
        archive.file(pathObject.path, { name: entryName })
      }
    })
  })
}

/**
 * Handles errors that occur during the download process.
 *
 * @param {*} error
 * @param {Response} res
 * @returns {*}
 */
module.exports.handleDownloadError = (error, res) => {
  if (!res.headersSent) {
    if (error.code === 'ENOENT') {
      return res.status(404).send('File not found')
    } else {
      return res.status(500).send('Download failed')
    }
  } else if (!res.destroyed && typeof res.destroy === 'function') {
    res.destroy()
  }
}
