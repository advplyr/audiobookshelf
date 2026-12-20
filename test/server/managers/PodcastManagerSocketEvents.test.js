const { expect } = require('chai')
const sinon = require('sinon')

const Logger = require('../../../server/Logger')
const PodcastManager = require('../../../server/managers/PodcastManager')
const PodcastEpisodeDownload = require('../../../server/objects/PodcastEpisodeDownload')
const { makeUser, connectUsers } = require('../socketTestUtils')

describe('PodcastManager socket events', () => {
  const admin = makeUser('admin', 'admin')
  const libraryA = makeUser('a', 'user', { accessAllLibraries: false, librariesAccessible: ['lib-a'] })
  const libraryB = makeUser('b', 'user', { accessAllLibraries: false, librariesAccessible: ['lib-b'] })
  // Can access lib-b but not items tagged "private"
  const libraryBNoPrivate = makeUser('b-tags', 'user', { accessAllLibraries: false, librariesAccessible: ['lib-b'], accessAllTags: false, selectedTagsNotAccessible: true, itemTagsSelected: ['private'] })

  const makeLibraryItem = (id, tags = []) => ({ id, libraryId: 'lib-b', path: `/podcasts/${id}`, media: { title: `Podcast ${id}`, tags, explicit: false } })

  const makeDownload = (libraryItem, url) => {
    const download = new PodcastEpisodeDownload()
    download.setData({ title: 'Episode', enclosure: { url } }, libraryItem, false, libraryItem.libraryId)
    return download
  }

  let sockets
  let podcastManager

  beforeEach(() => {
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'warn')
    sockets = connectUsers([admin, libraryA, libraryB, libraryBNoPrivate])
    podcastManager = new PodcastManager()
    // Something is already downloading, so new downloads are queued
    podcastManager.currentDownload = makeDownload(makeLibraryItem('busy'), 'https://example.com/busy.mp3')
  })

  afterEach(() => {
    sockets.restore()
    sinon.restore()
  })

  it('sends episode_download_queued only to users who can access the podcast', async () => {
    await podcastManager.startPodcastEpisodeDownload(makeDownload(makeLibraryItem('public'), 'https://example.com/1.mp3'))
    await podcastManager.startPodcastEpisodeDownload(makeDownload(makeLibraryItem('private', ['private']), 'https://example.com/2.mp3'))

    expect(sockets.received('admin', 'episode_download_queued')).to.have.length(2)
    expect(sockets.received('b', 'episode_download_queued')).to.have.length(2)
    expect(sockets.received('b-tags', 'episode_download_queued').map((d) => d.libraryItemId)).to.deep.equal(['public'])
    expect(sockets.received('a', 'episode_download_queued')).to.have.length(0)
  })

  it('sends episode_download_queue_cleared only to users who can access the podcast', async () => {
    const libraryItem = makeLibraryItem('private', ['private'])
    await podcastManager.startPodcastEpisodeDownload(makeDownload(libraryItem, 'https://example.com/2.mp3'))

    podcastManager.clearDownloadQueue(libraryItem)

    expect(podcastManager.downloadQueue).to.have.length(0)
    expect(sockets.received('admin', 'episode_download_queue_cleared')).to.deep.equal(['private'])
    expect(sockets.received('b', 'episode_download_queue_cleared')).to.deep.equal(['private'])
    expect(sockets.received('b-tags', 'episode_download_queue_cleared')).to.have.length(0)
    expect(sockets.received('a', 'episode_download_queue_cleared')).to.have.length(0)
  })
})
