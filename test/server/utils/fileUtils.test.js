const chai = require('chai')
const expect = chai.expect
const sinon = require('sinon')
const axios = require('axios')
const fileUtils = require('../../../server/utils/fileUtils')
const fs = require('fs')
const fileSystem = require('../../../server/libs/fsExtra')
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

  describe('downloadFile streaming', () => {
    let tempDir

    beforeEach(async () => {
      tempDir = await fs.promises.mkdtemp(Path.join(os.tmpdir(), 'abs-download-'))
      sinon.stub(Logger, 'debug')
      sinon.stub(Logger, 'error')
    })

    afterEach(async () => {
      await fs.promises.rm(tempDir, { recursive: true, force: true })
      sinon.restore()
    })

    // verify retry classification at the public download boundary
    it('distinguishes response failures from writer failures', async () => {
      const sourceError = Object.assign(new Error('connection reset'), { code: 'ECONNRESET' })
      const source = new Readable({
        // fail when the pipeline starts reading
        read() {
          this.destroy(sourceError)
        }
      })
      const adapter = sinon.stub(axios.defaults, 'adapter').resolves({ headers: {}, data: source, status: 200 })
      const sourceFailure = await getRejectedError(fileUtils.downloadFile('http://example.com/source', Path.join(tempDir, 'source.mp3')))
      expect(sourceFailure).to.equal(sourceError)
      expect(sourceFailure.podcastDownloadRetryable).to.equal(true)

      const writerError = Object.assign(new Error('disk full'), { code: 'ENOSPC' })
      const writer = new Writable({
        // fail the first local write
        write(chunk, encoding, callback) {
          callback(writerError)
        }
      })
      sinon.stub(fileSystem, 'createWriteStream').returns(writer)
      adapter.resolves({ headers: {}, data: Readable.from(['data']), status: 200 })
      const writerFailure = await getRejectedError(fileUtils.downloadFile('http://example.com/writer', Path.join(tempDir, 'writer.mp3')))
      expect(writerFailure).to.equal(writerError)
      expect(writerFailure.podcastDownloadRetryable).to.equal(false)
    })

    // verify the optional timer measures silence between response chunks
    it('leaves generic downloads alone, rejects stalls, and allows active transfers', async () => {
      const clock = sinon.useFakeTimers()
      const adapter = sinon.stub(axios.defaults, 'adapter')

      try {
        const generic = new PassThrough()
        adapter.resolves({ headers: {}, data: generic, status: 200 })
        const genericPath = Path.join(tempDir, 'generic.mp3')
        const genericWriter = fileSystem.createWriteStream(genericPath)
        const writerStub = sinon.stub(fileSystem, 'createWriteStream').returns(genericWriter)
        const genericDownload = fileUtils.downloadFile('http://example.com/generic', genericPath)
        await clock.tickAsync(60000)
        expect(generic.destroyed).to.equal(false)
        generic.end('complete')
        await genericDownload
        expect(generic.closed).to.equal(true)
        expect(genericWriter.closed).to.equal(true)
        expect(await fs.promises.readFile(genericPath, 'utf8')).to.equal('complete')
        writerStub.restore()

        const stalled = new PassThrough()
        adapter.resolves({ headers: {}, data: stalled, status: 200 })
        const stalledDownload = getRejectedError(fileUtils.downloadFile('http://example.com/stalled', Path.join(tempDir, 'stalled.mp3'), null, { idleTimeout: 100 }))
        await clock.tickAsync(100)
        const stalledError = await stalledDownload
        expect(stalledError.code).to.equal('PODCAST_DOWNLOAD_IDLE')
        expect(stalledError.podcastDownloadRetryable).to.equal(true)

        const active = new PassThrough()
        adapter.resolves({ headers: {}, data: active, status: 200 })
        const activeDownload = fileUtils.downloadFile('http://example.com/active', Path.join(tempDir, 'active.mp3'), null, { idleTimeout: 100 })
        // keep progress below the idle boundary
        for (let index = 0; index < 3; index++) {
          await clock.tickAsync(90)
          active.write('data')
        }
        active.end()
        await activeDownload
      } finally {
        clock.restore()
      }
    })

    // preserve decoding and raw response disposal
    it('decodes gzip and closes its raw body when decoding stalls', async () => {
      const clock = sinon.useFakeTimers()
      const encoded = gzipSync('complete media')
      const raw = new PassThrough()
      const adapter = sinon.stub(axios.defaults, 'adapter')
      adapter.onFirstCall().resolves({ headers: { 'content-encoding': 'gzip' }, data: Readable.from([encoded]), status: 200 })
      adapter.onSecondCall().resolves({ headers: { 'content-encoding': 'gzip' }, data: raw, status: 200 })
      const targetPath = Path.join(tempDir, 'gzip-media')

      try {
        await fileUtils.downloadFile('http://example.com/complete', targetPath)
        expect(await fs.promises.readFile(targetPath, 'utf8')).to.equal('complete media')

        raw.write(encoded.subarray(0, 10))
        const stalledDownload = getRejectedError(fileUtils.downloadFile('http://example.com/stalled', targetPath, null, { idleTimeout: 100 }))
        await clock.tickAsync(100)
        const error = await stalledDownload
        expect(error.code).to.equal('PODCAST_DOWNLOAD_IDLE')
        expect(raw.closed).to.equal(true)
      } finally {
        clock.restore()
      }
    })

    // verify invalid media is rejected before a writer is opened
    it('rejects an invalid image and closes its unused body', async () => {
      const body = new PassThrough()
      sinon.stub(axios.defaults, 'adapter').resolves({ headers: { 'content-type': 'text/plain' }, data: body, status: 200 })
      const targetPath = Path.join(tempDir, 'invalid-image')

      const error = await getRejectedError(fileUtils.downloadImageFile('http://example.com/invalid', targetPath))
      expect(error.message).to.include('Invalid content type')
      expect(error.podcastDownloadRetryable).to.equal(false)
      expect(body.closed).to.equal(true)
      expect(fs.existsSync(targetPath)).to.equal(false)
    })

    // verify request errors survive response disposal
    it('preserves an HTTP status error while closing its body', async () => {
      const body = new PassThrough()
      const requestError = Object.assign(new Error('service unavailable'), { response: { status: 503, data: body } })
      sinon.stub(axios.defaults, 'adapter').rejects(requestError)
      const targetPath = Path.join(tempDir, 'unavailable.mp3')

      const error = await getRejectedError(fileUtils.downloadFile('http://example.com/unavailable', targetPath))
      expect(error).to.equal(requestError)
      expect(error.response.status).to.equal(503)
      expect(body.closed).to.equal(true)
      expect(fs.existsSync(targetPath)).to.equal(false)
    })
  })
})
