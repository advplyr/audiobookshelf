const { expect } = require('chai')
const sinon = require('sinon')
const axios = require('axios')
const os = require('node:os')
const Path = require('node:path')
const { createServer } = require('node:http')
const { Readable } = require('node:stream')
const { setImmediate: nextTurn } = require('node:timers/promises')
const fs = require('../../../server/libs/fsExtra')
const fileUtils = require('../../../server/utils/fileUtils')
const ffmpegHelpers = require('../../../server/utils/ffmpegHelpers')
const PodcastEpisodeDownload = require('../../../server/objects/PodcastEpisodeDownload')
const PodcastManager = require('../../../server/managers/PodcastManager')
const SocketAuthority = require('../../../server/SocketAuthority')
const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const NotificationManager = require('../../../server/managers/NotificationManager')
const TaskManager = require('../../../server/managers/TaskManager')
const Watcher = require('../../../server/Watcher')

// build an episode without a database or remote feed
function makeDownload(path, title, isAutoDownload = false, libraryItemId = 'podcast') {
  const episode = { title, enclosure: { url: `https://example.test/${title}.mp3` } }
  const libraryItem = { id: libraryItemId, path, libraryId: 'library', media: { title: 'Podcast' } }
  const download = new PodcastEpisodeDownload()
  download.setData(episode, libraryItem, isAutoDownload, libraryItem.libraryId)
  return download
}

// model a retryable tagged request failure
function transientFailure() {
  return { success: false, isRequestError: true, error: { code: 'ECONNRESET' } }
}

// keep registration real while replacing the external database and notifications
function stubEpisodeRegistration(libraryItemId, save = sinon.stub().resolves()) {
  const episode = { id: 'db-episode', toOldJSONExpanded: () => ({ id: 'db-episode' }) }
  const libraryItem = {
    id: libraryItemId,
    media: { id: 'media', numEpisodes: 1, podcastEpisodes: [] },
    libraryFiles: [],
    changed: sinon.stub(),
    save,
    toOldJSONExpanded: () => ({ id: libraryItemId })
  }
  sinon.stub(Database, 'libraryItemModel').get(() => ({ getExpandedById: sinon.stub().resolves(libraryItem) }))
  const createEpisode = sinon.stub().resolves(episode)
  sinon.stub(Database, 'podcastEpisodeModel').get(() => ({ createFromRssPodcastEpisode: createEpisode }))
  sinon.stub(SocketAuthority, 'libraryItemEmitter')
  const notify = sinon.stub(NotificationManager, 'onPodcastEpisodeDownloaded').resolves()
  return { createEpisode, notify }
}

// exercise the real queue with in-memory time and bounded files
describe('PodcastManager download retries', () => {
  let folder
  let clock
  let manager
  let tagged
  let sockets
  let attempts

  // isolate the slot, clock and singleton observers
  beforeEach(async () => {
    folder = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-podcast-test-'))
    clock = sinon.useFakeTimers({ now: 1000, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    manager = new PodcastManager()
    tagged = sinon.stub(ffmpegHelpers, 'downloadPodcastEpisode')
    sockets = sinon.stub(SocketAuthority, 'emitter')
    attempts = sinon.spy(manager, 'runDownloadAttempt')
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')
    sinon.stub(Watcher, 'addIgnoreDir')
    sinon.stub(Watcher, 'removeIgnoreDir')
  })

  // release synthetic files and global stubs
  afterEach(async () => {
    manager.clearDownloadQueue()
    clock.restore()
    sinon.restore()
    await fs.remove(folder)
  })

  // prove a temporary failure actually returns to the queue
  it('requeues a temporary failure without holding the active slot', async () => {
    const download = makeDownload(folder, 'first')
    tagged.resolves(transientFailure())

    await manager.startPodcastEpisodeDownload(download)

    expect(manager.currentDownload).to.equal(null)
    expect(manager.getDownloadQueueDetails().queue).to.deep.equal([download.toJSONForClient()])
    expect(sockets.getCalls().map(({ args }) => args[0])).to.include('episode_download_queued')
  })

  // hold the ready queue in order without blocking it on a cooling entry
  it('runs ready work FIFO during cooldown and never interrupts an active episode at the deadline', async () => {
    const first = makeDownload(folder, 'first')
    const second = makeDownload(folder, 'second', true)
    const third = makeDownload(folder, 'third')
    const secondTransfer = Promise.withResolvers()
    tagged.onFirstCall().resolves(transientFailure())
    tagged.onSecondCall().returns(secondTransfer.promise)
    tagged.resolves({ success: false, isRequestError: true })

    await manager.startPodcastEpisodeDownload(first)
    const duplicate = makeDownload(folder, 'first', true)
    expect(manager.startPodcastEpisodeDownload(duplicate)).to.equal(undefined)
    expect(manager.downloadQueue).to.deep.equal([first])

    const active = manager.startPodcastEpisodeDownload(second)
    manager.startPodcastEpisodeDownload(third)
    expect(manager.currentDownload).to.equal(second)
    await clock.tickAsync(29_999)
    expect(attempts.callCount).to.equal(2)
    await clock.tickAsync(1)
    expect(manager.currentDownload).to.equal(second)
    expect(attempts.callCount).to.equal(2)
    secondTransfer.resolve({ success: false, isRequestError: true })
    await active
    await attempts.lastCall.returnValue
    await attempts.lastCall.returnValue

    // the older retry is now ready and precedes the third entry
    expect(attempts.args.map(([job]) => job)).to.deep.equal([first, second, first, third])
    expect(manager.currentDownload).to.equal(null)
  })

  // split attempt removal from terminal failure on the existing socket contract
  it('wakes exactly three times, emits clean retry snapshots, and allows a fresh manual job', async () => {
    const download = makeDownload(folder, 'first', true)
    tagged.resolves(transientFailure())
    tagged.onSecondCall().resolves({ success: false, isRequestError: true, error: { response: { status: 503 } } })
    const finishTask = sinon.spy(TaskManager, 'taskFinished')
    await manager.startPodcastEpisodeDownload(download)

    const snapshot = manager.getDownloadQueueDetails().queue[0]
    expect(snapshot).to.include({ id: download.id, createdAt: 1000, startedAt: null, finishedAt: null, failed: false, isFinished: false })
    expect(snapshot).not.to.have.any.keys('retryCount', 'readyAt')
    const firstEvents = sockets.getCalls().filter(({ args }) => args[0].startsWith('episode_download_'))
    expect(firstEvents.map(({ args }) => args[0])).to.deep.equal(['episode_download_started', 'episode_download_finished', 'episode_download_queued'])
    expect(firstEvents[0].args[1]).to.include({ startedAt: 1000, finishedAt: null, failed: false, isFinished: false })
    expect(firstEvents[1].args[1]).to.include({ startedAt: 1000, finishedAt: null, failed: false, isFinished: false })
    expect(firstEvents[2].args[1]).to.deep.equal(snapshot)

    // advance each cooldown to just before its eligibility boundary
    for (const [index, delay] of [30_000, 120_000, 600_000].entries()) {
      await clock.tickAsync(delay - 1)
      expect(tagged.callCount).to.equal(index + 1)
      await clock.tickAsync(1)
      await attempts.lastCall.returnValue
      expect(tagged.callCount).to.equal(index + 2)
    }
    expect(finishTask.args.map(([task]) => task.isFailed)).to.deep.equal([false, false, false, true])
    expect(sockets.lastCall.args).to.deep.equal(['episode_download_finished', download.toJSONForClient()])
    expect(download.toJSONForClient()).to.include({ failed: true, isFinished: true, finishedAt: clock.now })
    expect(manager.getDownloadQueueDetails().queue).to.deep.equal([])
    expect(clock.countTimers()).to.equal(0)

    const manual = makeDownload(folder, 'first')
    await manager.startPodcastEpisodeDownload(manual)
    expect(manual.id).not.to.equal(download.id)
    expect(manager.downloadQueue).to.deep.equal([manual])
    expect(manual.retryCount).to.equal(1)
  })

  // clear delayed work without relying on a stale timer to know its owner
  it('clears cooling jobs by item and globally and does not restore them on restart', async () => {
    const first = makeDownload(folder, 'shared')
    const other = makeDownload(folder, 'shared', false, 'other-podcast')
    tagged.resolves(transientFailure())
    await manager.startPodcastEpisodeDownload(first)
    await manager.startPodcastEpisodeDownload(other)
    expect(manager.getEpisodeDownloadsInQueue(first.libraryItemId)).to.deep.equal([first])
    expect(new PodcastManager().getDownloadQueueDetails().queue).to.deep.equal([])
    manager.clearDownloadQueue(first.libraryItemId)
    expect(manager.downloadQueue).to.deep.equal([other])
    await clock.tickAsync(30_000)
    await attempts.lastCall.returnValue
    expect(attempts.args.map(([job]) => job)).to.deep.equal([first, other, other])
    manager.clearDownloadQueue()
    await clock.tickAsync(1_000_000)
    expect(attempts.callCount).to.equal(3)
    expect(clock.countTimers()).to.equal(0)
  })

  // do not mistake permanent HTTP or sink timeout errors for publisher failures
  it('does not requeue permanent HTTP errors or local writer failures', async () => {
    tagged.onFirstCall().resolves({ success: false, isRequestError: true, error: { response: { status: 410 }, code: 'ECONNRESET' } })
    tagged.resolves({ success: false })
    const untagged = sinon.stub(fileUtils, 'downloadFile').rejects(Object.assign(new Error('writer stalled'), { code: 'ETIMEDOUT', podcastDownloadRetryable: false }))
    const removed = makeDownload(folder, 'removed')
    const disk = makeDownload(folder, 'disk')
    await manager.startPodcastEpisodeDownload(removed)
    await manager.startPodcastEpisodeDownload(disk)
    expect(untagged.callCount).to.equal(1)
    expect(removed.failed && disk.failed).to.equal(true)
    expect(manager.downloadQueue).to.deep.equal([])
    expect(clock.countTimers()).to.equal(0)
    expect(await fs.readdir(folder)).to.deep.equal([])
  })

  // exercise same-name promotion and one real registration after a retry
  it('registers a successful automatic retry once without overwriting existing media', async () => {
    const download = makeDownload(folder, 'first', true)
    const originalPath = download.targetPath
    const { createEpisode, notify } = stubEpisodeRegistration(download.libraryItemId)
    await fs.writeFile(originalPath, 'existing media')
    sinon.stub(manager, 'probeAudioFile').resolves({})
    tagged.onFirstCall().resolves(transientFailure())
    // write only to the real attempt-owned staging path
    tagged.callsFake(async (_download, stagedPath) => {
      expect(fileUtils.shouldIgnoreFile(fileUtils.filePathToPOSIX(stagedPath))).to.equal('dotpath')
      await fs.writeFile(stagedPath, 'media bytes')
      return { success: true }
    })

    await manager.startPodcastEpisodeDownload(download)
    await clock.tickAsync(30_000)
    await attempts.lastCall.returnValue

    expect(await fs.readFile(originalPath, 'utf8')).to.equal('existing media')
    expect(await fs.readFile(download.targetPath, 'utf8')).to.equal('media bytes')
    expect(await fs.readdir(folder)).to.have.members([Path.basename(originalPath), Path.basename(download.targetPath)])
    expect(download.toJSONForClient()).to.include({ appendRandomId: true, failed: false, isFinished: true })
    expect(createEpisode.callCount).to.equal(1)
    expect(createEpisode.firstCall.args[2].metadata.path).to.equal(download.targetPath)
    expect(notify.callCount).to.equal(1)
    expect(Watcher.ignoreFilePathsDownloading.has(download.targetPath)).to.equal(false)
    expect(manager.downloadQueue).to.deep.equal([])
  })

  // preserve media on post-insert failure and advance to the waiting episode
  it('does not re-download or unlink audio after an episode insert succeeds', async () => {
    const download = makeDownload(folder, 'first')
    const next = makeDownload(folder, 'next')
    const { createEpisode, notify } = stubEpisodeRegistration(download.libraryItemId, sinon.stub().rejects(new Error('save failed after insert')))
    sinon.stub(manager, 'probeAudioFile').resolves({})
    // publish a staged file for the first episode
    tagged.onFirstCall().callsFake(async (_download, stagedPath) => {
      await fs.writeFile(stagedPath, 'verified media')
      return { success: true }
    })
    tagged.resolves({ success: false, isRequestError: true })

    const result = manager.startPodcastEpisodeDownload(download)
    manager.startPodcastEpisodeDownload(next)
    await result
    await attempts.lastCall.returnValue

    expect(download.failed).to.equal(true)
    expect(await fs.readdir(folder)).to.deep.equal([Path.basename(download.targetPath)])
    expect(await fs.readFile(download.targetPath, 'utf8')).to.equal('verified media')
    expect(createEpisode.callCount).to.equal(1)
    expect(notify.called).to.equal(false)
    expect(attempts.args.map(([job]) => job)).to.deep.equal([download, next])
    expect(manager.downloadQueue).to.deep.equal([])
  })

  // a rejected insert must not leave audio for a later attempt to collide with
  it('removes audio after a rejected episode insert so a manual retry can reuse the name', async () => {
    const download = makeDownload(folder, 'first')
    const { createEpisode } = stubEpisodeRegistration(download.libraryItemId)
    createEpisode.onFirstCall().rejects(Object.assign(new Error('database is busy'), { code: 'SQLITE_BUSY' }))
    sinon.stub(manager, 'probeAudioFile').resolves({})
    // produce a complete file for both download attempts
    tagged.callsFake(async (_download, stagedPath) => {
      await fs.writeFile(stagedPath, 'verified media')
      return { success: true }
    })

    await manager.startPodcastEpisodeDownload(download)
    expect(download.failed).to.equal(true)
    expect(manager.downloadQueue).to.deep.equal([])
    expect(await fs.readdir(folder)).to.deep.equal([])

    const manual = makeDownload(folder, 'first')
    await manager.startPodcastEpisodeDownload(manual)

    expect(manual.failed).to.equal(false)
    expect(manual.appendRandomId).to.equal(false)
    expect(createEpisode.callCount).to.equal(2)
    expect(await fs.readdir(folder)).to.deep.equal(['first.mp3'])
    expect(await fs.readFile(manual.targetPath, 'utf8')).to.equal('verified media')
  })

  // compete at the publication syscall, after any possible ownership check
  it('publishes under another name without overwriting a file created at the last moment', async () => {
    const download = makeDownload(folder, 'first')
    const originalPath = download.targetPath
    const { createEpisode } = stubEpisodeRegistration(download.libraryItemId)
    sinon.stub(manager, 'probeAudioFile').resolves({})
    // give the manager a complete staged file
    tagged.callsFake(async (_download, stagedPath) => {
      await fs.writeFile(stagedPath, 'verified media')
      return { success: true }
    })
    // inject a concurrent writer immediately before the filesystem operation
    const compete = (publish) => async (stagedPath, path) => {
      // occupy the unsuffixed path at the last possible moment
      if (path === originalPath) await fs.writeFile(path, 'other writer')
      return publish(stagedPath, path)
    }
    const link = fs.link
    sinon.stub(fs, 'link').callsFake(compete(link))

    await manager.startPodcastEpisodeDownload(download)

    expect(download.failed).to.equal(false)
    expect(download.appendRandomId).to.equal(true)
    expect(createEpisode.callCount).to.equal(1)
    expect(createEpisode.firstCall.args[2].metadata.path).to.equal(download.targetPath)
    expect(await fs.readdir(folder)).to.have.members([Path.basename(originalPath), Path.basename(download.targetPath)])
    expect(await fs.readFile(originalPath, 'utf8')).to.equal('other writer')
    expect(await fs.readFile(download.targetPath, 'utf8')).to.equal('verified media')
  })

  // keep foreign media intact even when it arrives after the identity check
  for (const restoreCollision of [false, true]) {
    // run the same cleanup race with a free and an occupied restore path
    it(`preserves a concurrent replacement during rejected-insert cleanup${restoreCollision ? ' when restoration collides' : ''}`, async () => {
      const download = makeDownload(folder, 'first')
      const path = download.targetPath
      const { createEpisode } = stubEpisodeRegistration(download.libraryItemId)
      createEpisode.rejects(new Error('insert rejected'))
      sinon.stub(manager, 'probeAudioFile').resolves({})
      // stage the bytes that failed registration
      tagged.callsFake(async (_download, stagedPath) => {
        await fs.writeFile(stagedPath, 'our unregistered media')
        return { success: true }
      })
      const lstat = fs.lstat
      let replaced = false
      // change the filename immediately after the old identity has been read
      sinon.stub(fs, 'lstat').callsFake(async (candidate, ...args) => {
        const original = await lstat(candidate, ...args)
        // only inject the race during rollback of published audio
        if (candidate === path && createEpisode.called && !replaced) {
          replaced = true
          await fs.unlink(path)
          await fs.writeFile(path, 'displaced media')
        }
        return original
      })
      const link = fs.link
      // occupy the public slot after quarantine but before exclusive restoration
      sinon.stub(fs, 'link').callsFake(async (source, target) => {
        // only race the rollback, not the original publication
        if (restoreCollision && target === path && createEpisode.called) await fs.writeFile(path, 'new public media', { flag: 'wx' })
        return link(source, target)
      })

      await manager.startPodcastEpisodeDownload(download)

      expect(replaced).to.equal(true)
      expect(download.failed).to.equal(true)
      expect(manager.currentDownload).to.equal(null)
      expect(await fs.readFile(path, 'utf8')).to.equal(restoreCollision ? 'new public media' : 'displaced media')
      const otherFiles = (await fs.readdir(folder)).filter((name) => name !== Path.basename(path))
      // preserve exactly one recoverable copy when restoration cannot finish
      if (restoreCollision) {
        expect(otherFiles).to.have.length(1)
        const recovery = Path.join(folder, otherFiles[0])
        const entries = await fs.readdir(recovery)
        expect(entries).to.have.length(1)
        const recoveryPath = Path.join(recovery, entries[0])
        expect(await fs.readFile(recoveryPath, 'utf8')).to.equal('displaced media')
        expect(Logger.error.calledWith(sinon.match(recoveryPath))).to.equal(true)
      } else {
        expect(otherFiles).to.deep.equal([])
      }
    })
  }

  // reserve bytes for the identifier even when the title alone fills the limit
  it('publishes a maximum-length title with a distinct suffix', async () => {
    const download = makeDownload(folder, 'a'.repeat(130))
    const originalPath = download.targetPath
    stubEpisodeRegistration(download.libraryItemId)
    sinon.stub(manager, 'probeAudioFile').resolves({})
    await fs.writeFile(originalPath, 'existing audio')
    // stage the complete download under its fixed local filename
    tagged.callsFake(async (_download, stagedPath) => {
      await fs.writeFile(stagedPath, 'new audio')
      return { success: true }
    })

    await manager.startPodcastEpisodeDownload(download)

    expect(download.failed).to.equal(false)
    expect(download.targetFilename.endsWith(` (${download.id}).mp3`)).to.equal(true)
    expect(Buffer.byteLength(download.targetFilename, 'utf16le')).to.be.at.most(255)
    expect(await fs.readFile(originalPath, 'utf8')).to.equal('existing audio')
    expect(await fs.readFile(download.targetPath, 'utf8')).to.equal('new audio')
  })

  // fail closed when a volume cannot publish atomically
  it('does not fall back to overwriting or copying when hard links are unsupported', async () => {
    const download = makeDownload(folder, 'first')
    const { createEpisode } = stubEpisodeRegistration(download.libraryItemId)
    sinon.stub(manager, 'probeAudioFile').resolves({})
    const rename = sinon.spy(fs, 'rename')
    sinon.stub(fs, 'link').rejects(Object.assign(new Error('hard links are unsupported'), { code: 'EOPNOTSUPP' }))
    // prepare complete media without publishing any bytes to its final path
    tagged.callsFake(async (_download, stagedPath) => {
      await fs.writeFile(stagedPath, 'verified media')
      return { success: true }
    })

    await manager.startPodcastEpisodeDownload(download)

    expect(download.failed).to.equal(true)
    expect(createEpisode.called).to.equal(false)
    expect(rename.called).to.equal(false)
    expect(Watcher.ignoreFilePathsDownloading.has(download.targetPath)).to.equal(false)
    expect(await fs.readdir(folder)).to.deep.equal([])
  })

  // verify unexpected exceptions cannot strand a later download
  it('advances after exceptions during attempt setup, cleanup, and reporting', async () => {
    const first = makeDownload(folder, 'setup')
    const second = makeDownload(folder, 'report')
    const third = makeDownload(folder, 'next')
    sinon.stub(fs, 'mkdtemp').callThrough().onFirstCall().rejects(new Error('cannot create staging directory'))
    sinon.stub(fs, 'remove').callThrough().onFirstCall().rejects(new Error('cannot remove staging directory'))
    sockets.withArgs('episode_download_finished', sinon.match({ id: second.id })).throws(new Error('socket delivery failed'))
    tagged.resolves({ success: false, isRequestError: true })

    const result = manager.startPodcastEpisodeDownload(first)
    manager.startPodcastEpisodeDownload(second)
    manager.startPodcastEpisodeDownload(third)
    await result
    await attempts.lastCall.returnValue
    await attempts.lastCall.returnValue
    expect(manager.currentDownload).to.equal(null)
    expect(attempts.args.map(([job]) => job)).to.deep.equal([first, second, third])
    expect(Watcher.removeIgnoreDir.callCount).to.equal(3)
    const remaining = await fs.readdir(folder)
    expect(remaining).to.have.length(1)
    expect(fileUtils.shouldIgnoreFile(remaining[0])).to.equal('dotfile')
  })

  // hold body cleanup open without depending on network timing
  it('waits for the rejected untagged response to close before starting the next download', async () => {
    const closing = Promise.withResolvers()
    const release = Promise.withResolvers()
    const body = new Readable({
      // provide an unread response body
      read() {},
      // delay the close event until the assertions finish
      destroy(error, callback) {
        closing.resolve()
        void release.promise.then(() => callback(error))
      }
    })
    sinon.stub(axios.defaults, 'adapter').rejects(Object.assign(new Error('unavailable'), { response: { status: 503, data: body } }))
    const first = makeDownload(folder, 'first')
    const second = makeDownload(folder, 'second')
    tagged.onFirstCall().resolves({ success: false })
    tagged.resolves({ success: false, isRequestError: true })
    const cleanup = sinon.spy(manager, 'releasePodcastDownloadFiles')

    const result = manager.startPodcastEpisodeDownload(first)
    manager.startPodcastEpisodeDownload(second)
    try {
      await closing.promise
      await nextTurn()
      expect(cleanup.called).to.equal(false)
      expect(manager.currentDownload).to.equal(first)
      expect(attempts.callCount).to.equal(1)
    } finally {
      release.resolve()
      await result
      await attempts.lastCall.returnValue
    }
    expect(body.closed).to.equal(true)
    expect(attempts.args.map(([job]) => job)).to.deep.equal([first, second])
    expect(manager.downloadQueue).to.deep.equal([first])
  })

  // treat an aborted real HTTP fallback as one attempt and advance after closure
  it('advances the queue after a loopback fallback stream abort and removes its partial output', async () => {
    const first = makeDownload(folder, 'first')
    const second = makeDownload(folder, 'second')
    const { createEpisode } = stubEpisodeRegistration(second.libraryItemId)
    sinon.stub(manager, 'probeAudioFile').resolves({})
    let mediaResponse
    let writer
    // leave the source open until a real client write is queued
    const server = createServer((_req, res) => {
      mediaResponse = res
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': 20 })
      res.write('part')
    })
    const listening = Promise.withResolvers()
    server.listen(0, '127.0.0.1', listening.resolve)
    await listening.promise
    first.url = `http://127.0.0.1:${server.address().port}/first.mp3`
    const originalFilter = global.DisableSsrfRequestFilter
    // limit the test override to the exact loopback URL
    global.DisableSsrfRequestFilter = (url) => url === first.url
    const createWriter = fs.createWriteStream
    // disconnect the loopback sender only after the destination receives bytes
    sinon.stub(fs, 'createWriteStream').callsFake((...args) => {
      writer = createWriter(...args)
      const write = writer.write
      // queue the first chunk, then abort with more bytes advertised
      writer.write = (...writeArgs) => {
        const result = write.apply(writer, writeArgs)
        mediaResponse.destroy()
        return result
      }
      return writer
    })
    tagged.onFirstCall().resolves({ success: false })
    // assert the real writer closed and the stage was removed before B owns the slot
    tagged.onSecondCall().callsFake(async (_download, stagedPath) => {
      expect(writer.closed).to.equal(true)
      expect(await fs.pathExists(Path.dirname(writer.path))).to.equal(false)
      await fs.writeFile(stagedPath, 'second media')
      return { success: true }
    })

    try {
      const result = manager.startPodcastEpisodeDownload(first)
      manager.startPodcastEpisodeDownload(second)
      await result
      await attempts.lastCall.returnValue
      expect(manager.downloadQueue).to.deep.equal([first])
      expect(first.retryCount).to.equal(1)
      expect(second.isFinished && !second.failed).to.equal(true)
      expect(createEpisode.callCount).to.equal(1)
      expect(await fs.readdir(folder)).to.deep.equal(['second.mp3'])
    } finally {
      global.DisableSsrfRequestFilter = originalFilter
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })
})
