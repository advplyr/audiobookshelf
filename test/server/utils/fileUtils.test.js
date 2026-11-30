const chai = require('chai')
const expect = chai.expect
const sinon = require('sinon')
const axios = require('axios')
const { setImmediate: nextTurn } = require('node:timers/promises')
const fileUtils = require('../../../server/utils/fileUtils')
const fs = require('fs')
const http = require('http')
const os = require('os')
const Path = require('path')
const { PassThrough, Readable, Writable } = require('stream')
const { gzipSync } = require('node:zlib')
const Logger = require('../../../server/Logger')

/**
 * Capture a required promise rejection.
 *
 * @param {Promise<*>} promise
 * @returns {Promise<Error>}
 */
async function getRejectedError(promise) {
  try {
    await promise
  } catch (error) {
    return error
  }

  throw new Error('Expected promise to reject')
}

/**
 * Listen on an isolated loopback port.
 *
 * @param {import('http').Server} server
 * @returns {Promise<string>}
 */
function listenOnLoopback(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve(`http://127.0.0.1:${address.port}`)
    })
  })
}

/**
 * Close a loopback test server.
 *
 * @param {import('http').Server} server
 * @returns {Promise<void>}
 */
function closeServer(server) {
  // skip servers that already closed
  if (!server.listening) {
    return Promise.resolve()
  }

  server.closeAllConnections()
  // wait for the server and its connections to close
  return new Promise((resolve) => server.close(resolve))
}

describe('fileUtils', () => {
  it('shouldIgnoreFile', () => {
    global.isWin = process.platform === 'win32'

    const testCases = [
      { path: 'test.txt', expected: null },
      { path: 'folder/test.mp3', expected: null },
      { path: 'normal/path/file.m4b', expected: null },
      { path: 'test.txt.part', expected: '.part file' },
      { path: 'test.txt.tmp', expected: '.tmp file' },
      { path: 'test.txt.crdownload', expected: '.crdownload file' },
      { path: 'test.txt.download', expected: '.download file' },
      { path: 'test.txt.bak', expected: '.bak file' },
      { path: 'test.txt.old', expected: '.old file' },
      { path: 'test.txt.temp', expected: '.temp file' },
      { path: 'test.txt.tempfile', expected: '.tempfile file' },
      { path: 'test.txt.tempfile~', expected: '.tempfile~ file' },
      { path: '.gitignore', expected: 'dotfile' },
      { path: 'folder/.hidden', expected: 'dotfile' },
      { path: '.git/config', expected: 'dotpath' },
      { path: 'path/.hidden/file.txt', expected: 'dotpath' },
      { path: '@eaDir', expected: '@eaDir directory' },
      { path: 'folder/@eaDir', expected: '@eaDir directory' },
      { path: 'path/@eaDir/file.txt', expected: '@eaDir directory' },
      { path: '.hidden/test.tmp', expected: 'dotpath' },
      { path: '@eaDir/test.part', expected: '@eaDir directory' }
    ]

    testCases.forEach(({ path, expected }) => {
      const result = fileUtils.shouldIgnoreFile(path)
      expect(result).to.equal(expected)
    })
  })

  describe('recurseFiles', () => {
    let readdirStub, realpathStub, statStub

    beforeEach(() => {
      global.isWin = process.platform === 'win32'

      // Mock file structure with normalized paths
      const mockDirContents = new Map([
        ['/test', ['file1.mp3', 'subfolder', 'ignoreme', 'ignoremenot.mp3', 'temp.mp3.tmp']],
        ['/test/subfolder', ['file2.m4b']],
        ['/test/ignoreme', ['.ignore', 'ignored.mp3']]
      ])

      const mockStats = new Map([
        ['/test/file1.mp3', { isDirectory: () => false, size: 1024, mtimeMs: Date.now(), ino: '1' }],
        ['/test/subfolder', { isDirectory: () => true, size: 0, mtimeMs: Date.now(), ino: '2' }],
        ['/test/subfolder/file2.m4b', { isDirectory: () => false, size: 1024, mtimeMs: Date.now(), ino: '3' }],
        ['/test/ignoreme', { isDirectory: () => true, size: 0, mtimeMs: Date.now(), ino: '4' }],
        ['/test/ignoreme/.ignore', { isDirectory: () => false, size: 0, mtimeMs: Date.now(), ino: '5' }],
        ['/test/ignoreme/ignored.mp3', { isDirectory: () => false, size: 1024, mtimeMs: Date.now(), ino: '6' }],
        ['/test/ignoremenot.mp3', { isDirectory: () => false, size: 1024, mtimeMs: Date.now(), ino: '7' }],
        ['/test/temp.mp3.tmp', { isDirectory: () => false, size: 1024, mtimeMs: Date.now(), ino: '8' }]
      ])

      // Stub fs.readdir
      readdirStub = sinon.stub(fs, 'readdir')
      readdirStub.callsFake((path, callback) => {
        const contents = mockDirContents.get(path)
        if (contents) {
          callback(null, contents)
        } else {
          callback(new Error(`ENOENT: no such file or directory, scandir '${path}'`))
        }
      })

      // Stub fs.realpath
      realpathStub = sinon.stub(fs, 'realpath')
      realpathStub.callsFake((path, callback) => {
        // Return normalized path
        callback(null, fileUtils.filePathToPOSIX(path).replace(/\/$/, ''))
      })

      // Stub fs.stat
      statStub = sinon.stub(fs, 'stat')
      statStub.callsFake((path, callback) => {
        const normalizedPath = fileUtils.filePathToPOSIX(path).replace(/\/$/, '')
        const stats = mockStats.get(normalizedPath)
        if (stats) {
          callback(null, stats)
        } else {
          callback(new Error(`ENOENT: no such file or directory, stat '${normalizedPath}'`))
        }
      })

      // Stub Logger
      sinon.stub(Logger, 'debug')
    })

    afterEach(() => {
      sinon.restore()
    })

    it('should return filtered file list', async () => {
      const files = await fileUtils.recurseFiles('/test')
      expect(files).to.be.an('array')
      expect(files).to.have.lengthOf(3)

      expect(files[0]).to.deep.equal({
        name: 'file1.mp3',
        path: 'file1.mp3',
        reldirpath: '',
        fullpath: '/test/file1.mp3',
        extension: '.mp3',
        deep: 0
      })

      expect(files[1]).to.deep.equal({
        name: 'ignoremenot.mp3',
        path: 'ignoremenot.mp3',
        reldirpath: '',
        fullpath: '/test/ignoremenot.mp3',
        extension: '.mp3',
        deep: 0
      })

      expect(files[2]).to.deep.equal({
        name: 'file2.m4b',
        path: 'subfolder/file2.m4b',
        reldirpath: 'subfolder',
        fullpath: '/test/subfolder/file2.m4b',
        extension: '.m4b',
        deep: 1
      })
    })
  })

  describe('pipelineDownloadStream', () => {
    // verify successful writes close their file handles
    it('writes the complete body and closes the destination', async () => {
      const tempDir = await fs.promises.mkdtemp(Path.join(os.tmpdir(), 'abs-download-'))
      const targetPath = Path.join(tempDir, 'episode.mp3')
      const destination = fs.createWriteStream(targetPath)

      try {
        await fileUtils.pipelineDownloadStream(Readable.from([Buffer.from('complete')]), destination)

        expect(destination.closed).to.equal(true)
        expect(await fs.promises.readFile(targetPath, 'utf8')).to.equal('complete')
      } finally {
        await fs.promises.rm(tempDir, { recursive: true, force: true })
      }
    })

    // verify source errors own retry classification
    it('destroys the destination and classifies source errors as retryable', async () => {
      const source = new PassThrough()
      const destination = new PassThrough()
      const download = fileUtils.pipelineDownloadStream(source, destination)
      const sourceError = Object.assign(new Error('connection reset'), { code: 'ECONNRESET' })

      source.write('partial')
      source.destroy(sourceError)

      const error = await getRejectedError(download)
      expect(error).to.equal(sourceError)
      expect(error.podcastDownloadRetryable).to.equal(true)
      expect(source.destroyed).to.equal(true)
      expect(destination.destroyed).to.equal(true)
    })

    // verify silent source closure is not confused with a sink failure
    it('classifies premature source closure as retryable', async () => {
      const source = new PassThrough()
      const destination = new PassThrough()
      const download = fileUtils.pipelineDownloadStream(source, destination)

      source.write('partial')
      source.destroy()

      const error = await getRejectedError(download)
      expect(error.code).to.equal('ERR_STREAM_PREMATURE_CLOSE')
      expect(error.podcastDownloadRetryable).to.equal(true)
      expect(destination.destroyed).to.equal(true)
    })

    // verify local write failures never become network retries
    it('classifies destination failures as non-retryable', async () => {
      const sinkError = Object.assign(new Error('disk full'), { code: 'ENOSPC' })
      const destination = new Writable({
        // fail the first destination write
        write(chunk, encoding, callback) {
          callback(sinkError)
        }
      })

      const error = await getRejectedError(fileUtils.pipelineDownloadStream(Readable.from(['data']), destination))
      expect(error).to.equal(sinkError)
      expect(error.podcastDownloadRetryable).to.equal(false)
    })

    // verify idle time is measured between chunks
    it('times out a stalled source but allows a long active transfer', async () => {
      const clock = sinon.useFakeTimers()
      const stalledSource = new PassThrough()
      const stalledDestination = new PassThrough()
      const stalledDownload = getRejectedError(fileUtils.pipelineDownloadStream(stalledSource, stalledDestination, { idleTimeout: 100 }))

      try {
        await clock.tickAsync(100)
        const stalledError = await stalledDownload
        expect(stalledError.code).to.equal('PODCAST_DOWNLOAD_IDLE')
        expect(stalledError.podcastDownloadRetryable).to.equal(true)
        expect(stalledDestination.destroyed).to.equal(true)

        const activeSource = new PassThrough()
        const activeDestination = new PassThrough()
        activeDestination.resume()
        const activeDownload = fileUtils.pipelineDownloadStream(activeSource, activeDestination, { idleTimeout: 100 })

        // keep progress below the idle boundary
        for (let index = 0; index < 3; index++) {
          await clock.tickAsync(90)
          activeSource.write('data')
        }
        activeSource.end()
        await activeDownload
      } finally {
        clock.restore()
      }
    })

    // verify generic downloads remain free of a progress watchdog
    it('does not time out a generic stream without an idle timeout', async () => {
      const clock = sinon.useFakeTimers()
      const source = new PassThrough()
      const destination = new PassThrough()
      destination.resume()
      const download = fileUtils.pipelineDownloadStream(source, destination)

      try {
        await clock.tickAsync(60000)
        expect(source.destroyed).to.equal(false)
        source.end('complete')
        await download
      } finally {
        clock.restore()
      }
    })
  })

  describe('getPodcastDownloadIdleTimeout', () => {
    let originalTimeout

    beforeEach(() => {
      originalTimeout = global.PodcastDownloadTimeout
    })

    afterEach(() => {
      global.PodcastDownloadTimeout = originalTimeout
    })

    // verify valid existing configuration is reused
    it('uses a positive configured timeout', () => {
      global.PodcastDownloadTimeout = 45000
      expect(fileUtils.getPodcastDownloadIdleTimeout()).to.equal(45000)
    })

    // verify invalid configuration cannot disable liveness
    it('uses thirty seconds for a missing or non-positive timeout', () => {
      const invalidTimeouts = [undefined, 0, -1, Number.NaN]

      // check each invalid configured value
      for (const timeout of invalidTimeouts) {
        global.PodcastDownloadTimeout = timeout
        expect(fileUtils.getPodcastDownloadIdleTimeout()).to.equal(30000)
      }
    })
  })

  describe('downloadFile streaming', () => {
    let originalDisableSsrfRequestFilter
    let tempDir

    beforeEach(async () => {
      originalDisableSsrfRequestFilter = global.DisableSsrfRequestFilter
      // allow only this suite's isolated loopback fixtures
      global.DisableSsrfRequestFilter = (url) => new URL(url).hostname === '127.0.0.1'
      tempDir = await fs.promises.mkdtemp(Path.join(os.tmpdir(), 'abs-download-'))
      sinon.stub(Logger, 'debug')
      sinon.stub(Logger, 'error')
    })

    afterEach(async () => {
      global.DisableSsrfRequestFilter = originalDisableSsrfRequestFilter
      await fs.promises.rm(tempDir, { recursive: true, force: true })
      sinon.restore()
    })

    // verify the real axios body abort releases the writer
    it('rejects an interrupted loopback response and closes the target file', async () => {
      const server = http.createServer((request, response) => {
        response.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': '100' })
        response.write('partial')
        global.setImmediate(() => response.destroy())
      })
      const baseUrl = await listenOnLoopback(server)
      const targetPath = Path.join(tempDir, 'interrupted.mp3')

      try {
        const error = await getRejectedError(fileUtils.downloadFile(`${baseUrl}/interrupted`, targetPath, null, { idleTimeout: 1000 }))
        expect(error.podcastDownloadRetryable).to.equal(true)
        await fs.promises.rename(targetPath, `${targetPath}.closed`)
      } finally {
        await closeServer(server)
      }
    })

    // verify post-header silence uses the progress watchdog
    it('rejects a loopback response that stops making progress', async () => {
      const server = http.createServer((request, response) => {
        response.writeHead(200, { 'Content-Type': 'audio/mpeg' })
        response.flushHeaders()
      })
      const baseUrl = await listenOnLoopback(server)
      const targetPath = Path.join(tempDir, 'stalled.mp3')

      try {
        const error = await getRejectedError(fileUtils.downloadFile(`${baseUrl}/stalled`, targetPath, null, { idleTimeout: 20 }))
        expect(error.code).to.equal('PODCAST_DOWNLOAD_IDLE')
        expect(error.podcastDownloadRetryable).to.equal(true)
        await fs.promises.rename(targetPath, `${targetPath}.closed`)
      } finally {
        await closeServer(server)
      }
    })

    // preserve decompression and tear down the raw HTTP connection on stalls
    it('decodes gzip and closes the underlying connection if decoding stalls', async () => {
      const encoded = gzipSync('complete media')
      const closed = Promise.withResolvers()
      // expose one complete gzip body and one stalled response
      const server = http.createServer((request, response) => {
        response.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Encoding': 'gzip' })
        // let the completed body prove existing compression compatibility
        if (request.url === '/complete') {
          response.end(encoded)
        } else {
          response.once('close', closed.resolve)
          response.write(encoded.subarray(0, 10))
        }
      })
      const baseUrl = await listenOnLoopback(server)
      const targetPath = Path.join(tempDir, 'gzip-media')

      try {
        await fileUtils.downloadFile(`${baseUrl}/complete`, targetPath)
        expect(await fs.promises.readFile(targetPath, 'utf8')).to.equal('complete media')
        const error = await getRejectedError(fileUtils.downloadFile(`${baseUrl}/stalled`, targetPath, null, { idleTimeout: 20 }))
        expect(error.code).to.equal('PODCAST_DOWNLOAD_IDLE')
        await closed.promise
      } finally {
        await closeServer(server)
      }
    })

    // verify invalid content closes the unused response body
    it('rejects an invalid image before creating a destination', async () => {
      const responseClosed = Promise.withResolvers()
      const server = http.createServer((request, response) => {
        response.on('close', responseClosed.resolve)
        response.writeHead(200, { 'Content-Type': 'text/plain' })
        response.write('not an image')
      })
      const baseUrl = await listenOnLoopback(server)
      const targetPath = Path.join(tempDir, 'invalid-image')

      try {
        const error = await getRejectedError(fileUtils.downloadImageFile(`${baseUrl}/invalid`, targetPath))
        expect(error.message).to.include('Invalid content type')
        expect(error.podcastDownloadRetryable).to.equal(false)
        await responseClosed.promise
        expect(fs.existsSync(targetPath)).to.equal(false)
      } finally {
        await closeServer(server)
      }
    })

    // verify rejection waits for the stream's asynchronous teardown
    it('waits for an invalid image response to close before rejecting', async () => {
      const closing = Promise.withResolvers()
      const release = Promise.withResolvers()
      const body = new Readable({
        // provide an unread response body
        read() {},
        // delay the close event after destroy has been called
        destroy(error, callback) {
          closing.resolve()
          void release.promise.then(() => callback(error))
        }
      })
      sinon.stub(axios.defaults, 'adapter').resolves({ headers: { 'content-type': 'text/plain' }, data: body, status: 200 })
      const path = Path.join(tempDir, 'invalid-image')
      let error
      // record rejection independently of actual body closure
      const result = fileUtils.downloadImageFile('http://127.0.0.1/unused', path).catch((reason) => {
        error = reason
      })

      try {
        await closing.promise
        await nextTurn()
        expect(error).to.equal(undefined)
      } finally {
        release.resolve()
        await result
      }

      expect(error.message).to.include('Invalid content type')
      expect(body.closed).to.equal(true)
      expect(fs.existsSync(path)).to.equal(false)
    })

    // verify axios rejection bodies do not remain open
    it('preserves an HTTP error while disposing its streamed body', async () => {
      const responseClosed = Promise.withResolvers()
      const server = http.createServer((request, response) => {
        response.on('close', responseClosed.resolve)
        response.writeHead(503, { 'Content-Type': 'text/plain' })
        response.write('temporarily unavailable')
      })
      const baseUrl = await listenOnLoopback(server)
      const targetPath = Path.join(tempDir, 'unavailable.mp3')

      try {
        const error = await getRejectedError(fileUtils.downloadFile(`${baseUrl}/unavailable`, targetPath))
        expect(error.response.status).to.equal(503)
        expect(error.response.data.destroyed).to.equal(true)
        await responseClosed.promise
        expect(fs.existsSync(targetPath)).to.equal(false)
      } finally {
        await closeServer(server)
      }
    })
  })
})
