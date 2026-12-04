const { expect } = require('chai')
const sinon = require('sinon')
const os = require('os')
const Path = require('path')
const fs = require('../../../server/libs/fsExtra')
const Logger = require('../../../server/Logger')
const Watcher = require('../../../server/Watcher')
const SocketAuthority = require('../../../server/SocketAuthority')
const TaskManager = require('../../../server/managers/TaskManager')
const ffmpegHelpers = require('../../../server/utils/ffmpegHelpers')
const PodcastManager = require('../../../server/managers/PodcastManager')
const PodcastEpisodeDownload = require('../../../server/objects/PodcastEpisodeDownload')

describe('PodcastManager', () => {
  describe('startPodcastEpisodeDownload', () => {
    let podcastDir
    let task

    beforeEach(async () => {
      podcastDir = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-podcast-'))
      task = { setFailed: sinon.spy(), setFinished: sinon.spy() }

      sinon.stub(Logger, 'info')
      sinon.stub(Logger, 'warn')
      sinon.stub(Logger, 'error')
      sinon.stub(Logger, 'debug')
      sinon.stub(TaskManager, 'createAndAddTask').returns(task)
      sinon.stub(TaskManager, 'taskFinished')
      sinon.stub(SocketAuthority, 'emitter')
      sinon.stub(Watcher, 'addIgnoreDir')
      sinon.stub(Watcher, 'removeIgnoreDir')

      // Lets the retry download reach the unreachable url below instead of being blocked by the SSRF filter
      global.DisableSsrfRequestFilter = () => true
    })

    afterEach(async () => {
      sinon.restore()
      delete global.DisableSsrfRequestFilter
      await fs.remove(podcastDir)
    })

    function createDownload() {
      const episode = { title: 'Episode 1', enclosure: { url: 'http://127.0.0.1:9/episode-1.mp3' } }
      const libraryItem = { id: 'li_1', path: podcastDir, media: { title: 'Podcast' } }
      const download = new PodcastEpisodeDownload()
      download.setData(episode, libraryItem, false, 'lib_1')
      return download
    }

    it('removes the partial file when both download attempts fail', async () => {
      const download = createDownload()
      sinon.stub(ffmpegHelpers, 'downloadPodcastEpisode').callsFake(async (episodeDownload) => {
        await fs.writeFile(episodeDownload.targetPath, 'partial audio')
        return { success: false }
      })

      await new PodcastManager().startPodcastEpisodeDownload(download)

      expect(task.setFailed.calledOnce).to.be.true
      expect(await fs.pathExists(download.targetPath)).to.be.false
      expect(await fs.readdir(podcastDir)).to.be.empty
    })
  })
})
