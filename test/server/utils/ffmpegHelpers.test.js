const { expect } = require('chai')
const sinon = require('sinon')
const fileUtils = require('../../../server/utils/fileUtils')
const fs = require('../../../server/libs/fsExtra')
const EventEmitter = require('events')
const { PassThrough } = require('stream')
const { setImmediate: waitForImmediate } = require('timers/promises')
const Ffmpeg = require('../../../server/libs/fluentFfmpeg')

const { generateFFMetadata, addCoverAndMetadataToFile, runPodcastFfmpeg } = require('../../../server/utils/ffmpegHelpers')

global.isWin = process.platform === 'win32'

describe('generateFFMetadata', () => {
  function createTestSetup() {
    const metadata = {
      title: 'My Audiobook',
      artist: 'John Doe',
      album: 'Best Audiobooks'
    }

    const chapters = [
      { start: 0, end: 1000, title: 'Chapter 1' },
      { start: 1000, end: 2000, title: 'Chapter 2' }
    ]

    return { metadata, chapters }
  }

  let metadata = null
  let chapters = null
  beforeEach(() => {
    const input = createTestSetup()
    metadata = input.metadata
    chapters = input.chapters
  })

  it('should generate ffmetadata content with chapters', () => {
    const result = generateFFMetadata(metadata, chapters)

    expect(result).to.equal(';FFMETADATA1\ntitle=My Audiobook\nartist=John Doe\nalbum=Best Audiobooks\n\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1000000\ntitle=Chapter 1\n\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=1000000\nEND=2000000\ntitle=Chapter 2\n')
  })

  it('should generate ffmetadata content without chapters', () => {
    chapters = null

    const result = generateFFMetadata(metadata, chapters)

    expect(result).to.equal(';FFMETADATA1\ntitle=My Audiobook\nartist=John Doe\nalbum=Best Audiobooks\n')
  })

  it('should handle chapters with no title', () => {
    chapters = [
      { start: 0, end: 1000 },
      { start: 1000, end: 2000 }
    ]

    const result = generateFFMetadata(metadata, chapters)

    expect(result).to.equal(';FFMETADATA1\ntitle=My Audiobook\nartist=John Doe\nalbum=Best Audiobooks\n\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1000000\n\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=1000000\nEND=2000000\n')
  })

  it('should handle metadata escaping special characters (=, ;, #,  and a newline)', () => {
    metadata.title = 'My Audiobook; with = special # characters\n'
    chapters[0].title = 'Chapter #1'

    const result = generateFFMetadata(metadata, chapters)

    expect(result).to.equal(';FFMETADATA1\ntitle=My Audiobook\\; with \\= special \\# characters\\\n\nartist=John Doe\nalbum=Best Audiobooks\n\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1000000\ntitle=Chapter \\#1\n\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=1000000\nEND=2000000\ntitle=Chapter 2\n')
  })
})

describe('addCoverAndMetadataToFile', () => {
  function createTestSetup() {
    const audioFilePath = '/path/to/audio/file.mp3'
    const coverFilePath = '/path/to/cover/image.jpg'
    const metadataFilePath = '/path/to/metadata/file.txt'
    const track = 1
    const mimeType = 'audio/mpeg'

    const ffmpegStub = new EventEmitter()
    ffmpegStub.input = sinon.stub().returnsThis()
    ffmpegStub.outputOptions = sinon.stub().returnsThis()
    ffmpegStub.output = sinon.stub().returnsThis()
    ffmpegStub.input = sinon.stub().returnsThis()
    ffmpegStub.run = sinon.stub().callsFake(() => {
      ffmpegStub.emit('end')
    })
    const copyStub = sinon.stub().resolves()
    const fsRemoveStub = sinon.stub(fs, 'remove').resolves()

    return { audioFilePath, coverFilePath, metadataFilePath, track, mimeType, ffmpegStub, copyStub, fsRemoveStub }
  }

  let audioFilePath = null
  let coverFilePath = null
  let metadataFilePath = null
  let track = null
  let mimeType = null
  let ffmpegStub = null
  let copyStub = null
  let fsRemoveStub = null
  beforeEach(() => {
    const input = createTestSetup()
    audioFilePath = input.audioFilePath
    coverFilePath = input.coverFilePath
    metadataFilePath = input.metadataFilePath
    track = input.track
    mimeType = input.mimeType
    ffmpegStub = input.ffmpegStub
    copyStub = input.copyStub
    fsRemoveStub = input.fsRemoveStub
  })

  it('should add cover image and metadata to audio file', async () => {
    // Act
    await addCoverAndMetadataToFile(audioFilePath, coverFilePath, metadataFilePath, track, mimeType, null, ffmpegStub, copyStub)

    // Assert
    expect(ffmpegStub.input.calledThrice).to.be.true
    expect(ffmpegStub.input.getCall(0).args[0]).to.equal(audioFilePath)
    expect(ffmpegStub.input.getCall(1).args[0]).to.equal(metadataFilePath)
    expect(ffmpegStub.input.getCall(2).args[0]).to.equal(coverFilePath)

    expect(ffmpegStub.outputOptions.callCount).to.equal(4)
    expect(ffmpegStub.outputOptions.getCall(0).args[0]).to.deep.equal(['-map 0:a', '-map_metadata 1', '-map_metadata 0', '-map_chapters 1', '-c copy'])
    expect(ffmpegStub.outputOptions.getCall(1).args[0]).to.deep.equal(['-metadata track=1'])
    expect(ffmpegStub.outputOptions.getCall(2).args[0]).to.deep.equal(['-id3v2_version 3'])
    expect(ffmpegStub.outputOptions.getCall(3).args[0]).to.deep.equal(['-map 2:v', '-disposition:v:0 attached_pic', '-metadata:s:v', 'title=Cover', '-metadata:s:v', 'comment=Cover'])

    expect(ffmpegStub.output.calledOnce).to.be.true
    expect(ffmpegStub.output.firstCall.args[0]).to.equal('/path/to/audio/file.tmp.mp3')

    expect(ffmpegStub.run.calledOnce).to.be.true

    expect(copyStub.calledOnce).to.be.true
    expect(copyStub.firstCall.args[0]).to.equal('/path/to/audio/file.tmp.mp3')
    expect(copyStub.firstCall.args[1]).to.equal('/path/to/audio/file.mp3')
    expect(fsRemoveStub.calledOnce).to.be.true
    expect(fsRemoveStub.firstCall.args[0]).to.equal('/path/to/audio/file.tmp.mp3')

    // Restore the stub
    sinon.restore()
  })

  it('should handle missing cover image', async () => {
    // Arrange
    coverFilePath = null

    // Act
    await addCoverAndMetadataToFile(audioFilePath, coverFilePath, metadataFilePath, track, mimeType, null, ffmpegStub, copyStub)

    // Assert
    expect(ffmpegStub.input.calledTwice).to.be.true
    expect(ffmpegStub.input.getCall(0).args[0]).to.equal(audioFilePath)
    expect(ffmpegStub.input.getCall(1).args[0]).to.equal(metadataFilePath)

    expect(ffmpegStub.outputOptions.callCount).to.equal(4)
    expect(ffmpegStub.outputOptions.getCall(0).args[0]).to.deep.equal(['-map 0:a', '-map_metadata 1', '-map_metadata 0', '-map_chapters 1', '-c copy'])
    expect(ffmpegStub.outputOptions.getCall(1).args[0]).to.deep.equal(['-metadata track=1'])
    expect(ffmpegStub.outputOptions.getCall(2).args[0]).to.deep.equal(['-id3v2_version 3'])
    expect(ffmpegStub.outputOptions.getCall(3).args[0]).to.deep.equal(['-map 0:v?'])

    expect(ffmpegStub.output.calledOnce).to.be.true
    expect(ffmpegStub.output.firstCall.args[0]).to.equal('/path/to/audio/file.tmp.mp3')

    expect(ffmpegStub.run.calledOnce).to.be.true

    expect(copyStub.callCount).to.equal(1)
    expect(copyStub.firstCall.args[0]).to.equal('/path/to/audio/file.tmp.mp3')
    expect(copyStub.firstCall.args[1]).to.equal('/path/to/audio/file.mp3')
    expect(fsRemoveStub.calledOnce).to.be.true
    expect(fsRemoveStub.firstCall.args[0]).to.equal('/path/to/audio/file.tmp.mp3')

    // Restore the stub
    sinon.restore()
  })

  it('should handle error during ffmpeg execution', async () => {
    // Arrange
    ffmpegStub.run = sinon.stub().callsFake(() => {
      ffmpegStub.emit('error', new Error('FFmpeg error'))
    })

    // Act
    try {
      await addCoverAndMetadataToFile(audioFilePath, coverFilePath, metadataFilePath, track, mimeType, null, ffmpegStub, copyStub)
      expect.fail('Expected an error to be thrown')
    } catch (error) {
      // Assert
      expect(error.message).to.equal('FFmpeg error')
    }

    // Assert
    expect(ffmpegStub.input.calledThrice).to.be.true
    expect(ffmpegStub.input.getCall(0).args[0]).to.equal(audioFilePath)
    expect(ffmpegStub.input.getCall(1).args[0]).to.equal(metadataFilePath)
    expect(ffmpegStub.input.getCall(2).args[0]).to.equal(coverFilePath)

    expect(ffmpegStub.outputOptions.callCount).to.equal(4)
    expect(ffmpegStub.outputOptions.getCall(0).args[0]).to.deep.equal(['-map 0:a', '-map_metadata 1', '-map_metadata 0', '-map_chapters 1', '-c copy'])
    expect(ffmpegStub.outputOptions.getCall(1).args[0]).to.deep.equal(['-metadata track=1'])
    expect(ffmpegStub.outputOptions.getCall(2).args[0]).to.deep.equal(['-id3v2_version 3'])
    expect(ffmpegStub.outputOptions.getCall(3).args[0]).to.deep.equal(['-map 2:v', '-disposition:v:0 attached_pic', '-metadata:s:v', 'title=Cover', '-metadata:s:v', 'comment=Cover'])

    expect(ffmpegStub.output.calledOnce).to.be.true
    expect(ffmpegStub.output.firstCall.args[0]).to.equal('/path/to/audio/file.tmp.mp3')

    expect(ffmpegStub.run.calledOnce).to.be.true

    expect(copyStub.called).to.be.false
    expect(fsRemoveStub.called).to.be.false

    // Restore the stub
    sinon.restore()
  })

  it('should handle m4b embedding', async () => {
    // Arrange
    mimeType = 'audio/mp4'
    audioFilePath = '/path/to/audio/file.m4b'

    // Act
    await addCoverAndMetadataToFile(audioFilePath, coverFilePath, metadataFilePath, track, mimeType, null, ffmpegStub, copyStub)

    // Assert
    expect(ffmpegStub.input.calledThrice).to.be.true
    expect(ffmpegStub.input.getCall(0).args[0]).to.equal(audioFilePath)
    expect(ffmpegStub.input.getCall(1).args[0]).to.equal(metadataFilePath)
    expect(ffmpegStub.input.getCall(2).args[0]).to.equal(coverFilePath)

    expect(ffmpegStub.outputOptions.callCount).to.equal(4)
    expect(ffmpegStub.outputOptions.getCall(0).args[0]).to.deep.equal(['-map 0:a', '-map_metadata 1', '-map_metadata 0', '-map_chapters 1', '-c copy'])
    expect(ffmpegStub.outputOptions.getCall(1).args[0]).to.deep.equal(['-metadata track=1'])
    expect(ffmpegStub.outputOptions.getCall(2).args[0]).to.deep.equal(['-f mp4'])
    expect(ffmpegStub.outputOptions.getCall(3).args[0]).to.deep.equal(['-map 2:v', '-disposition:v:0 attached_pic', '-metadata:s:v', 'title=Cover', '-metadata:s:v', 'comment=Cover'])

    expect(ffmpegStub.output.calledOnce).to.be.true
    expect(ffmpegStub.output.firstCall.args[0]).to.equal('/path/to/audio/file.tmp.m4b')

    expect(ffmpegStub.run.calledOnce).to.be.true

    expect(copyStub.calledOnce).to.be.true
    expect(copyStub.firstCall.args[0]).to.equal('/path/to/audio/file.tmp.m4b')
    expect(copyStub.firstCall.args[1]).to.equal('/path/to/audio/file.m4b')
    expect(fsRemoveStub.calledOnce).to.be.true
    expect(fsRemoveStub.firstCall.args[0]).to.equal('/path/to/audio/file.tmp.m4b')

    // Restore the stub
    sinon.restore()
  })
})

describe('runPodcastFfmpeg', () => {
  /**
   * build the podcast fields used by the tagged transfer.
   *
   * @returns {Object}
   */
  function createPodcastDownload() {
    return {
      url: 'https://example.com/episode.mp3',
      pubYear: 2026,
      libraryItem: {
        media: {
          title: 'Podcast',
          author: 'Author',
          genres: ['Technology'],
          language: 'en',
          itunesId: '123',
          podcastType: 'episodic'
        }
      },
      rssPodcastEpisode: {
        title: 'Episode',
        description: 'Description',
        subtitle: 'Subtitle',
        season: '1',
        episode: '2',
        pubDate: '2026-11-30',
        episodeType: 'full',
        enclosure: {
          length: 1024
        }
      }
    }
  }

  /**
   * build a controllable command with the fluent methods under test.
   *
   * @param {PassThrough} source
   * @param {{ autoStart?: boolean }} [options]
   * @returns {EventEmitter & Record<string, sinon.SinonStub|Function>}
   */
  function createPodcastCommand(source, { autoStart = true } = {}) {
    const command = new EventEmitter()
    command.addOption = sinon.stub().returns(command)
    command.outputOptions = sinon.stub().returns(command)
    command.addOutput = sinon.stub().returns(command)
    command.cancel = sinon.stub().returns(command)
    command.start = () => {
      // mirror the wrapper's later input error listener
      source.on('error', (error) => {
        const wrappedError = new Error(`Input stream error: ${error.message}`)
        wrappedError.inputStreamError = error
        command.emit('error', wrappedError)
      })
      command.emit('start', 'ffmpeg fake')
    }
    command.run = sinon.stub().callsFake(() => {
      // leave preparation pending when the test controls process start
      if (autoStart) {
        command.start()
      }
    })
    return command
  }

  afterEach(() => {
    sinon.restore()
  })

  it('waits for the ffmpeg process to close after a source error', async () => {
    const source = new PassThrough()
    const command = createPodcastCommand(source)
    const sourceError = new Error('connection reset')
    let settled = false
    const resultPromise = runPodcastFfmpeg(createPodcastDownload(), source, '/tmp/podcast-stage.mp3', {
      commandFactory: () => command,
      idleTimeout: 60000
    })
    resultPromise.then(() => {
      settled = true
    })

    source.destroy(sourceError)
    await waitForImmediate()

    expect(settled).to.equal(false)
    expect(command.cancel.called).to.equal(true)

    command.emit('processClose', sourceError)
    const result = await resultPromise

    expect(result).to.deep.equal({ success: false, isRequestError: true, error: sourceError })
  })

  // check that the real wrapper waits for node child-process closure
  it('waits for a spawned child and the source to close after an abort', async () => {
    const source = new PassThrough()
    const command = Ffmpeg(source)
    const started = Promise.withResolvers()
    const closed = sinon.spy()
    command.on('start', started.resolve)
    command.on('processClose', closed)
    // substitute a harmless node process for the ffmpeg executable
    command._prepare = (callback) => callback(null, ['-e', 'process.stdin.resume(); setInterval(() => {}, 1000)'])
    // use the current node executable without an external binary
    command._getFfmpegPath = (callback) => callback(null, process.execPath)

    const resultPromise = runPodcastFfmpeg(createPodcastDownload(), source, 'unused.mp3', {
      // keep the vendor wrapper while controlling only the executable
      commandFactory: () => command,
      idleTimeout: 1000
    })

    try {
      await started.promise
      const sourceError = Object.assign(new Error('simulated transfer abort'), { code: 'ECONNRESET' })
      source.destroy(sourceError)
      const result = await resultPromise
      expect(result).to.deep.equal({ success: false, isRequestError: true, error: sourceError })
      expect(closed.calledOnce).to.equal(true)
      expect(source.closed).to.equal(true)
    } finally {
      // do not leave a fixture child running if the assertion fails
      command.cancel()
    }
  })

  it('classifies a progress-idle timeout after process closure', async () => {
    const clock = sinon.useFakeTimers()
    const source = new PassThrough()
    const command = createPodcastCommand(source)
    const resultPromise = runPodcastFfmpeg(createPodcastDownload(), source, '/tmp/podcast-stage.mp3', {
      commandFactory: () => command,
      clock,
      idleTimeout: 100
    })

    await clock.tickAsync(100)
    command.emit('processClose')
    const result = await resultPromise

    expect(result.success).to.equal(false)
    expect(result.isRequestError).to.equal(true)
    expect(result.error.code).to.equal('PODCAST_DOWNLOAD_IDLE')
    expect(source.destroyed).to.equal(true)
  })

  it('cancels a source failure that happens before ffmpeg starts', async () => {
    const source = new PassThrough()
    const command = createPodcastCommand(source, { autoStart: false })
    const sourceError = new Error('response aborted during prepare')
    const resultPromise = runPodcastFfmpeg(createPodcastDownload(), source, '/tmp/podcast-stage.mp3', {
      commandFactory: () => command,
      idleTimeout: 60000
    })

    source.destroy(sourceError)
    const result = await resultPromise

    expect(result).to.deep.equal({ success: false, isRequestError: true, error: sourceError })
    expect(command.cancel.calledOnce).to.equal(true)
    expect(command.run.calledOnce).to.equal(true)
  })

  it('prevents the vendored wrapper from spawning after cancellation during path lookup', async () => {
    const source = new PassThrough()
    const command = Ffmpeg(source)
    const sourceError = new Error('response aborted during path lookup')
    const startListener = sinon.spy()
    let resolveFfmpegPath

    command.on('start', startListener)
    command._prepare = sinon.stub().callsFake((callback) => {
      callback(null, ['-i', 'pipe:0', '/tmp/podcast-stage.mp3'])
    })
    command._getFfmpegPath = sinon.stub().callsFake((callback) => {
      resolveFfmpegPath = callback
    })

    const resultPromise = runPodcastFfmpeg(createPodcastDownload(), source, '/tmp/podcast-stage.mp3', {
      commandFactory: () => command,
      idleTimeout: 60000
    })

    source.destroy(sourceError)
    const result = await resultPromise
    resolveFfmpegPath(null, '/missing/ffmpeg-must-not-spawn')
    await waitForImmediate()

    expect(result).to.deep.equal({ success: false, isRequestError: true, error: sourceError })
    expect(command._getFfmpegPath.calledOnce).to.equal(true)
    expect(startListener.called).to.equal(false)
  })

  // abort while an actual subprocess is still preparing the command
  it('waits for capability child closure after cancellation during preparation', async () => {
    const source = new PassThrough()
    const command = Ffmpeg(source)
    const preparing = Promise.withResolvers()
    // replace only the binary to exercise the vendored spawn and cancellation path
    command._getFfmpegPath = (callback) => callback(null, process.execPath)
    // launch a stand-in capability command that remains active until killed
    command._prepare = (callback) => {
      command._spawnFfmpeg(['-e', 'setInterval(() => {}, 1000)'], {}, preparing.resolve, callback)
    }

    let settled = false
    const result = runPodcastFfmpeg(createPodcastDownload(), source, 'unused.mp3', {
      // keep preparation on the real wrapper
      commandFactory: () => command,
      idleTimeout: 1000
    })
    // distinguish promise settlement from stream closure
    void result.then(() => {
      settled = true
    })
    const child = await preparing.promise
    const kill = child.kill.bind(child)
    const close = Promise.withResolvers()
    child.once('close', close.resolve)
    const signal = sinon.stub(child, 'kill').returns(true)

    try {
      source.destroy(new Error('response aborted while reading capabilities'))
      await waitForImmediate()
      expect(source.closed).to.equal(true)
      expect(settled).to.equal(false)
      expect(signal.calledWith('SIGKILL')).to.equal(true)
    } finally {
      kill('SIGKILL')
      await close.promise
      await result
    }
    expect((await result).success).to.equal(false)
  })

  it('keeps the idle watchdog active through child finalization', async () => {
    const clock = sinon.useFakeTimers()
    const source = new PassThrough()
    const command = createPodcastCommand(source)
    const resultPromise = runPodcastFfmpeg(createPodcastDownload(), source, '/tmp/podcast-stage.mp3', {
      commandFactory: () => command,
      clock,
      idleTimeout: 100
    })

    source.end('audio')
    await clock.tickAsync(0)
    await clock.tickAsync(75)
    command.emit('progress', { targetSize: 1, timemark: '00:00:01.00' })
    await clock.tickAsync(75)

    expect(command.cancel.called).to.equal(false)

    await clock.tickAsync(25)
    // a late completion cannot turn an expired transfer into success
    command.emit('end')
    command.emit('processClose')
    const result = await resultPromise

    expect(result.success).to.equal(false)
    expect(result.isRequestError).to.equal(true)
    expect(result.error.code).to.equal('PODCAST_DOWNLOAD_IDLE')
  })

  it('preserves metadata and output configuration on success', async () => {
    const source = new PassThrough()
    const command = createPodcastCommand(source)
    const resultPromise = runPodcastFfmpeg(createPodcastDownload(), source, '/tmp/podcast-stage.mp3', {
      commandFactory: () => command,
      idleTimeout: 60000
    })

    source.end('audio')
    await waitForImmediate()
    command.emit('processClose')
    command.emit('end')
    const result = await resultPromise

    expect(result).to.deep.equal({ success: true })
    expect(command.addOutput.calledOnceWith('/tmp/podcast-stage.mp3')).to.equal(true)
    expect(command.outputOptions.calledOnceWith('-c:a', 'copy', '-map', '0:a', '-metadata', 'podcast=1')).to.equal(true)
    expect(command.addOption.calledWith('-metadata', 'title=Episode')).to.equal(true)
  })

  it('keeps ffmpeg processing failures out of transport retry classification', async () => {
    const source = new PassThrough()
    const command = createPodcastCommand(source)
    const resultPromise = runPodcastFfmpeg(createPodcastDownload(), source, '/tmp/podcast-stage.mp3', {
      commandFactory: () => command,
      idleTimeout: 60000
    })

    command.emit('error', new Error('invalid media'))
    command.emit('processClose')
    const result = await resultPromise

    expect(result).to.deep.equal({ success: false })
    expect(source.destroyed).to.equal(true)
  })

  it('closes the response body when command configuration throws', async () => {
    const source = new PassThrough()
    const result = await runPodcastFfmpeg(createPodcastDownload(), source, '/tmp/podcast-stage.mp3', {
      commandFactory: () => ({})
    })

    expect(result).to.deep.equal({ success: false })
    expect(source.closed).to.equal(true)
  })
})
