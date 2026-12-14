const { expect } = require('chai')
const sinon = require('sinon')
const EventEmitter = require('events')

const Logger = require('../../../server/Logger')
const zipHelpers = require('../../../server/utils/zipHelpers')

describe('zipHelpers (#5847)', () => {
  afterEach(() => {
    sinon.restore()
  })

  function createFakeArchive({ finalizeResult = Promise.resolve() } = {}) {
    const archive = new EventEmitter()
    archive.pointer = sinon.stub().returns(1024)
    archive.pipe = sinon.stub()
    archive.unpipe = sinon.stub()
    archive.directory = sinon.stub()
    archive.file = sinon.stub()
    archive.finalize = sinon.stub().returns(finalizeResult)
    archive.abort = sinon.stub()
    archive.destroy = sinon.stub()
    return archive
  }

  function createFakeRes({ writableEnded = false, headersSent = false, destroyed = false } = {}) {
    const res = new EventEmitter()
    res.writableEnded = writableEnded
    res.headersSent = headersSent
    res.destroyed = destroyed
    res.attachment = sinon.spy()
    res.destroy = sinon.spy()
    return res
  }

  function withStubbedArchiver(archive, fn) {
    const archiverOrig = require.cache[require.resolve('../../../server/libs/archiver')]
    const prevExports = archiverOrig.exports
    archiverOrig.exports = sinon.stub().returns(archive)
    delete require.cache[require.resolve('../../../server/utils/zipHelpers')]
    const freshZipHelpers = require('../../../server/utils/zipHelpers')

    return Promise.resolve()
      .then(() => fn(freshZipHelpers))
      .finally(() => {
        archiverOrig.exports = prevExports
        delete require.cache[require.resolve('../../../server/utils/zipHelpers')]
      })
  }

  it('zipDirectoryPipe unpipes, aborts, and destroys archive on premature res close', async () => {
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    const archive = createFakeArchive()

    await withStubbedArchiver(archive, async (freshZipHelpers) => {
      const res = createFakeRes({ writableEnded: false })
      const prom = freshZipHelpers.zipDirectoryPipe('/tmp/book', 'book.zip', res)
      res.emit('close')
      await prom

      expect(res.attachment.calledOnceWithExactly('book.zip')).to.equal(true)
      expect(archive.unpipe.calledOnceWithExactly(res)).to.equal(true)
      expect(archive.abort.calledOnce).to.equal(true)
      expect(archive.destroy.calledOnce).to.equal(true)
    })
  })

  it('zipDirectoryPipe does not abort when res finished normally', async () => {
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    const archive = createFakeArchive()

    await withStubbedArchiver(archive, async (freshZipHelpers) => {
      const res = createFakeRes({ writableEnded: false })
      const prom = freshZipHelpers.zipDirectoryPipe('/tmp/book', 'book.zip', res)
      res.writableEnded = true
      res.emit('finish')
      res.emit('close')
      await prom

      expect(archive.abort.called).to.equal(false)
      expect(Logger.info.calledWith('1024 total bytes')).to.equal(true)
    })
  })

  it('zipDirectoryPipe unpipes, aborts, and rejects on ENOENT warning without resolving on close', async () => {
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    const archive = createFakeArchive()

    await withStubbedArchiver(archive, async (freshZipHelpers) => {
      const res = createFakeRes({ writableEnded: false })
      const prom = freshZipHelpers.zipDirectoryPipe('/tmp/book', 'book.zip', res)
      const enoent = Object.assign(new Error('missing file'), { code: 'ENOENT' })
      archive.emit('warning', enoent)
      res.emit('close')

      let caught = null
      try {
        await prom
      } catch (err) {
        caught = err
      }
      expect(caught).to.equal(enoent)
      expect(archive.unpipe.calledOnceWithExactly(res)).to.equal(true)
      expect(archive.abort.calledOnce).to.equal(true)
    })
  })

  it('zipDirectoryPipe rejects on non-ENOENT warning and archive error event', async () => {
    sinon.stub(Logger, 'error')
    const archive = createFakeArchive()

    await withStubbedArchiver(archive, async (freshZipHelpers) => {
      const res = createFakeRes({ writableEnded: false, headersSent: true })
      const prom = freshZipHelpers.zipDirectoryPipe('/tmp/book', 'book.zip', res)
      const err = Object.assign(new Error('permission denied'), { code: 'EACCES' })
      archive.emit('error', err)

      let caught = null
      try {
        await prom
      } catch (e) {
        caught = e
      }
      expect(caught).to.equal(err)
      expect(res.destroy.calledOnceWithExactly()).to.equal(true)
    })

    const archive2 = createFakeArchive()
    await withStubbedArchiver(archive2, async (freshZipHelpers) => {
      const res = createFakeRes({ writableEnded: false })
      const prom = freshZipHelpers.zipDirectoryPipe('/tmp/book', 'book.zip', res)
      const warnErr = Object.assign(new Error('stat failure'), { code: 'EACCES' })
      archive2.emit('warning', warnErr)

      let caught = null
      try {
        await prom
      } catch (e) {
        caught = e
      }
      expect(caught).to.equal(warnErr)
      expect(archive2.abort.calledOnce).to.equal(true)
      expect(Logger.error.calledWith(sinon.match('Archiver error: stat failure'))).to.equal(true)
    })
  })

  it('zipDirectoryPipe rejects immediately when res is already destroyed or writableEnded', async () => {
    const archive = createFakeArchive()
    await withStubbedArchiver(archive, async (freshZipHelpers) => {
      const res = createFakeRes({ destroyed: true })
      let caught = null
      try {
        await freshZipHelpers.zipDirectoryPipe('/tmp/book', 'book.zip', res)
      } catch (e) {
        caught = e
      }
      expect(caught).to.be.an('error')
      expect(caught.message).to.equal('Response stream already closed')
      expect(res.attachment.called).to.equal(false)
    })
  })

  it('zipDirectoryPipe rejects on finalize() rejection and res error event', async () => {
    sinon.stub(Logger, 'error')
    const finalizeErr = new Error('finalize failed')
    const archive = createFakeArchive({ finalizeResult: Promise.reject(finalizeErr) })

    await withStubbedArchiver(archive, async (freshZipHelpers) => {
      const res = createFakeRes({ writableEnded: false })
      let caught = null
      try {
        await freshZipHelpers.zipDirectoryPipe('/tmp/book', 'book.zip', res)
      } catch (e) {
        caught = e
      }
      expect(caught).to.equal(finalizeErr)
      expect(archive.abort.calledOnce).to.equal(true)
    })

    const archive2 = createFakeArchive()
    await withStubbedArchiver(archive2, async (freshZipHelpers) => {
      const res = createFakeRes({ writableEnded: false })
      const prom = freshZipHelpers.zipDirectoryPipe('/tmp/book', 'book.zip', res)
      const pipeErr = new Error('EPIPE')
      res.emit('error', pipeErr)

      let caught = null
      try {
        await prom
      } catch (e) {
        caught = e
      }
      expect(caught).to.equal(pipeErr)
      expect(archive2.abort.calledOnce).to.equal(true)
    })
  })

  it('zipDirectoriesPipe handles directories, files with basename fallback, normal close, and premature close', async () => {
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    const archive = createFakeArchive()

    await withStubbedArchiver(archive, async (freshZipHelpers) => {
      const res = createFakeRes({ writableEnded: false })
      const prom = freshZipHelpers.zipDirectoriesPipe(
        [
          { path: '/tmp/book-dir', isFile: false },
          { path: '/tmp/a.mp3', isFile: true, name: 'custom.mp3' }
        ],
        'multi.zip',
        res
      )
      res.writableEnded = true
      res.emit('close')
      await prom

      expect(archive.directory.calledOnceWithExactly('/tmp/book-dir', 'book-dir')).to.equal(true)
      expect(archive.file.calledOnceWithExactly('/tmp/a.mp3', { name: 'custom.mp3' })).to.equal(true)
      expect(archive.abort.called).to.equal(false)
    })

    const archive2 = createFakeArchive()
    await withStubbedArchiver(archive2, async (freshZipHelpers) => {
      const res = createFakeRes({ writableEnded: false })
      const prom = freshZipHelpers.zipDirectoriesPipe([{ path: '/tmp/a.mp3', isFile: true }], 'multi.zip', res)
      res.emit('close')
      await prom
      expect(archive2.abort.calledOnce).to.equal(true)
    })
  })

  it('zipDirectoriesPipe aborts and rejects on ENOENT warning', async () => {
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    const archive = createFakeArchive()

    await withStubbedArchiver(archive, async (freshZipHelpers) => {
      const res = createFakeRes({ writableEnded: false })
      const prom = freshZipHelpers.zipDirectoriesPipe([{ path: '/tmp/a.mp3', isFile: true, name: 'a.mp3' }], 'multi.zip', res)
      const enoent = Object.assign(new Error('missing file'), { code: 'ENOENT' })
      archive.emit('warning', enoent)

      let caught = null
      try {
        await prom
      } catch (err) {
        caught = err
      }
      expect(caught).to.equal(enoent)
      expect(archive.abort.calledOnce).to.equal(true)
    })
  })

  it('handleDownloadError returns 404/500 before headersSent and destroys res after headersSent', () => {
    const statusStub = sinon.stub().returns({ send: sinon.stub().returns('sent') })
    const res = { headersSent: false, status: statusStub }
    zipHelpers.handleDownloadError({ code: 'ENOENT' }, res)
    expect(statusStub.calledWithExactly(404)).to.equal(true)

    zipHelpers.handleDownloadError({ code: 'EIO' }, res)
    expect(statusStub.calledWithExactly(500)).to.equal(true)

    const err = new Error('mid-stream error')
    const sentRes = { headersSent: true, destroyed: false, destroy: sinon.spy() }
    zipHelpers.handleDownloadError(err, sentRes)
    expect(sentRes.destroy.calledOnceWithExactly()).to.equal(true)
  })
})
