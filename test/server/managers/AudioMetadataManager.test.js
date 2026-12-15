const { expect } = require('chai')
const sinon = require('sinon')
const fs = require('../../../server/libs/fsExtra')
const fileUtils = require('../../../server/utils/fileUtils')
const ffmpegHelpers = require('../../../server/utils/ffmpegHelpers')
const musicMetadataHelpers = require('../../../server/utils/musicMetadataHelpers')
const SocketAuthority = require('../../../server/SocketAuthority')
const TaskManager = require('../../../server/managers/TaskManager')
const Task = require('../../../server/objects/Task')
const AudioMetadataManager = require('../../../server/managers/AudioMetadataManager')

describe('AudioMetadataManager chapter embedding', () => {
  let manager, task, write, fallback, metadataFile, backup, emit
  let oldMetadataPath

  beforeEach(() => {
    oldMetadataPath = global.MetadataPath
    global.MetadataPath = '/metadata'
    manager = new AudioMetadataManager()
    sinon.stub(fileUtils, 'isWritable').resolves(true)
    sinon.stub(fs, 'access').resolves()
    sinon.stub(fs, 'pathExists').resolves(true)
    sinon.stub(fs, 'remove').resolves()
    backup = sinon.stub(fs, 'copy').resolves()
    metadataFile = sinon.stub(ffmpegHelpers, 'writeFFMetadataFile').resolves(true)
    write = sinon.stub(musicMetadataHelpers, 'addCoverAndMetadataToFile').callsFake(async (...args) => args[6](100))
    fallback = sinon.stub(ffmpegHelpers, 'addCoverAndMetadataToFile').resolves()
    emit = sinon.stub(SocketAuthority, 'adminEmitter')
    sinon.stub(TaskManager, 'addTask')
    sinon.stub(TaskManager, 'taskFinished')
    task = new Task()
    task.data = {
      libraryItemId: 'book', libraryItemDir: '/books', itemCachePath: '/cache/book', coverPath: null,
      metadataObject: { title: 'Title' }, commonMetadata: { title: 'Title' }, duration: 10,
      chapters: [{ title: 'Chapter', start: 0, end: 9.5 }], options: { backupFiles: true },
      audioFiles: [{ path: '/books/book.m4b', filename: 'book.m4b', index: 1, ino: 'ino', duration: 10, mimeType: 'audio/mp4' }]
    }
  })

  afterEach(() => {
    sinon.restore()
    global.MetadataPath = oldMetadataPath
  })

  it('uses the QuickTime writer with a backup and emits normal track progress', async () => {
    await manager.runMetadataEmbed(task)
    expect(write.calledOnce).to.be.true
    expect(write.firstCall.args.slice(0, 6)).to.deep.equal(['/books/book.m4b', null, task.data.commonMetadata, task.data.chapters, 1, 1])
    expect(backup.calledOnceWithExactly('/books/book.m4b', '/cache/book/book.m4b')).to.be.true
    expect(backup.calledBefore(write)).to.be.true
    expect(fallback.notCalled).to.be.true
    expect(metadataFile.notCalled).to.be.true
    expect(emit.calledWithExactly('track_progress', { libraryItemId: 'book', ino: 'ino', progress: 100 })).to.be.true
    expect(task.isFinished).to.be.true
    expect(manager.tasksRunning).to.deep.equal([])
  })

  it('retains the FFmpeg path for non-MP4 files', async () => {
    task.data.audioFiles[0].mimeType = 'audio/mpeg'
    await manager.runMetadataEmbed(task)
    expect(write.notCalled).to.be.true
    expect(metadataFile.calledOnce).to.be.true
    expect(fallback.firstCall.args.slice(0, 5)).to.deep.equal(['/books/book.m4b', null, '/cache/book/ffmetadata.txt', 1, 'audio/mpeg'])
    expect(task.isFinished).to.be.true
  })

  it('routes mixed-format books per file instead of losing the MP4 MIME type', async () => {
    task.data.audioFiles.push({ path: '/books/part.mp3', filename: 'part.mp3', index: 2, ino: 'ino2', duration: 10, mimeType: 'audio/mpeg' })
    task.data.duration = 20
    task.data.chapters = null
    await manager.runMetadataEmbed(task)
    expect(write.firstCall.args[3]).to.equal(null)
    expect(write.firstCall.args[5]).to.equal(2)
    expect(fallback.firstCall.args[4]).to.equal('audio/mpeg')
    expect(metadataFile.calledOnce).to.be.true
    expect(task.isFinished).to.be.true
  })

  it('fails the task on invalid chapters without falling back to FFmpeg', async () => {
    write.rejects(new Error('MP4 chapter lists support at most 255 chapters'))
    await manager.runMetadataEmbed(task)
    expect(task.isFailed).to.be.true
    expect(task.errorKey).to.equal('MessageTaskFailedToEmbedMetadataInFile')
    expect(fallback.notCalled).to.be.true
    expect(emit.calledWith('track_finished')).to.be.false
    expect(manager.tasksRunning).to.deep.equal([])
  })

  it('snapshots common fields, chapters and per-file MIME types when queueing', async () => {
    const run = sinon.stub(manager, 'runMetadataEmbed').resolves()
    const item = { id: 'book', path: '/books/book.m4b', isFile: true, media: {
      title: 'Title', genres: ['Fiction'], duration: 10, chapters: [{ title: 'Chapter', start: 0, end: 9.5 }],
      includedAudioFiles: [{ index: 1, ino: 'ino', mimeType: 'audio/mp4', duration: 10, metadata: { filename: 'book.m4b', path: '/books/book.m4b' } }]
    } }
    await manager.updateMetadataForItem('user', item)
    item.media.genres.push('Other')
    item.media.chapters[0].title = 'Changed'
    const queued = run.firstCall.args[0].data
    expect(queued.commonMetadata.genres).to.deep.equal(['Fiction'])
    expect(queued.chapters[0].title).to.equal('Chapter')
    expect(queued.audioFiles[0].mimeType).to.equal('audio/mp4')
    expect(manager.getMetadataObjectForApi(item)).to.have.property('title', 'Title')
  })
})
