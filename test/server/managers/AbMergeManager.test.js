const { expect } = require('chai')
const sinon = require('sinon')
const Path = require('path')
const Os = require('os')
const fs = require('../../../server/libs/fsExtra')
const ffmpegHelpers = require('../../../server/utils/ffmpegHelpers')
const musicMetadataHelpers = require('../../../server/utils/musicMetadataHelpers')
const SocketAuthority = require('../../../server/SocketAuthority')
const TaskManager = require('../../../server/managers/TaskManager')
const Task = require('../../../server/objects/Task')
const AbMergeManager = require('../../../server/managers/AbMergeManager')

describe('AbMergeManager QuickTime metadata pass', () => {
  let directory, manager, task, item, merge, write, oldMetadataPath

  beforeEach(async () => {
    directory = await fs.mkdtemp(Path.join(Os.tmpdir(), 'abs-merge-metadata-test-'))
    oldMetadataPath = global.MetadataPath
    global.MetadataPath = directory
    manager = new AbMergeManager()
    await fs.ensureDir(Path.join(directory, 'cache/items'))
    const original = Path.join(directory, 'original.mp3')
    await fs.writeFile(original, 'original audio')
    await fs.ensureDir(Path.join(directory, 'cache/items/book'))
    item = { id: 'book', path: original, isFile: true, media: {
      title: 'Title', genres: ['Fiction'], duration: 3,
      chapters: [{ title: 'Chapter', start: 0, end: 2.75 }],
      includedAudioFiles: [{ index: 1, ino: 'ino', duration: 3, metadata: { path: original, ext: '.mp3' } }]
    } }
    task = new Task()
    task.id = 'task'
    task.data = {
      libraryItemId: 'book', libraryItemDir: directory, originalTrackPaths: [original], inos: ['ino'],
      itemCachePath: Path.join(directory, 'cache/items/book'), tempFilepath: Path.join(directory, 'cache/items/book/merged.m4b'),
      targetFilepath: Path.join(directory, 'merged.m4b'), commonMetadata: { title: 'Title' }, chapters: item.media.chapters,
      coverPath: null, duration: 3
    }
    merge = sinon.stub(ffmpegHelpers, 'mergeAudioFiles').callsFake(async (...args) => fs.writeFile(args[3], 'encoded audio'))
    write = sinon.stub(musicMetadataHelpers, 'addCoverAndMetadataToFile').callsFake(async (...args) => {
      await fs.appendFile(args[0], ' with tags')
      args[7](100)
    })
    sinon.stub(SocketAuthority, 'adminEmitter')
    sinon.stub(TaskManager, 'addTask')
    sinon.stub(TaskManager, 'taskFinished')
  })

  afterEach(async () => {
    sinon.restore()
    global.MetadataPath = oldMetadataPath
    await fs.remove(directory)
  })

  it('keeps the FFmpeg encoder but replaces its second audio remux with QuickTime metadata writing', async () => {
    const legacyEmbed = sinon.stub(ffmpegHelpers, 'addCoverAndMetadataToFile')
    const metadataFile = sinon.stub(ffmpegHelpers, 'writeFFMetadataFile')
    await manager.runAudiobookMerge(item, task, {})
    expect(merge.calledOnce).to.be.true
    expect(write.firstCall.args.slice(0, 7)).to.deep.equal([task.data.tempFilepath, null, { title: 'Title' }, item.media.chapters, 1, 1, 3])
    expect(legacyEmbed.notCalled).to.be.true
    expect(metadataFile.notCalled).to.be.true
    expect(await fs.readFile(task.data.targetFilepath, 'utf8')).to.equal('encoded audio with tags')
    expect(await fs.readFile(Path.join(task.data.itemCachePath, 'original.mp3'), 'utf8')).to.equal('original audio')
    expect(await fs.pathExists(task.data.tempFilepath)).to.be.false
    expect(SocketAuthority.adminEmitter.calledWithExactly('task_progress', { libraryItemId: 'book', progress: 100 })).to.be.true
    expect(task.isFinished).to.be.true
    expect(task.isFailed).to.be.false
    expect(task.data).not.to.have.property('metadataPromise')
  })

  for (const reject of [false, true]) {
    it(`waits for an in-flight metadata write to ${reject ? 'reject' : 'finish'} before cleaning up a cancelled merge`, async () => {
      let finish, notifyStarted
      const started = new Promise((resolve) => { notifyStarted = resolve })
      write.callsFake((...args) => {
        notifyStarted()
        return new Promise((resolve, fail) => { finish = reject ? () => fail(new Error('Write interrupted')) : () => { args[7](100); resolve() } })
      })
      const running = manager.runAudiobookMerge(item, task, {})
      await started
      const cancelling = manager.cancelEncode(task)
      expect(task.isFailed).to.be.true
      expect(await fs.pathExists(task.data.tempFilepath)).to.be.true
      expect(await fs.readFile(item.path, 'utf8')).to.equal('original audio')
      finish()
      await Promise.all([running, cancelling])
      expect(await fs.pathExists(task.data.tempFilepath)).to.be.false
      expect(await fs.pathExists(task.data.targetFilepath)).to.be.false
      expect(await fs.readFile(item.path, 'utf8')).to.equal('original audio')
      expect(task.data).not.to.have.property('metadataPromise')
      expect(manager.pendingTasks).to.deep.equal([])
      expect(SocketAuthority.adminEmitter.calledWithExactly('task_progress', { libraryItemId: 'book', progress: 100 })).to.be.false
    })
  }

  it('rejects invalid metadata without moving original tracks or performing a lossy fallback', async () => {
    const legacyEmbed = sinon.stub(ffmpegHelpers, 'addCoverAndMetadataToFile')
    write.rejects(new Error('Invalid chapter end'))
    const cleanup = sinon.spy(manager, 'removeTask')
    await manager.runAudiobookMerge(item, task, {})
    await cleanup.firstCall.returnValue
    expect(task.isFailed).to.be.true
    expect(task.errorKey).to.equal('MessageTaskFailedToEmbedMetadataInFile')
    expect(await fs.readFile(item.path, 'utf8')).to.equal('original audio')
    expect(await fs.pathExists(task.data.targetFilepath)).to.be.false
    expect(await fs.pathExists(task.data.tempFilepath)).to.be.false
    expect(legacyEmbed.notCalled).to.be.true
  })

  it('snapshots common metadata and chapters when starting a merge', async () => {
    const run = sinon.stub(manager, 'runAudiobookMerge').resolves()
    await manager.startAudiobookMerge('user', item, {})
    item.media.genres.push('Other')
    item.media.chapters[0].title = 'Changed'
    const data = run.firstCall.args[1].data
    expect(data.commonMetadata.genres).to.deep.equal(['Fiction'])
    expect(data.chapters[0].title).to.equal('Chapter')
    expect(data).not.to.have.property('ffmetadataPath')
  })
})
