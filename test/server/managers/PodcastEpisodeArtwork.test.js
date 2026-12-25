const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const axios = require('axios')

const Database = require('../../../server/Database')
const PodcastManager = require('../../../server/managers/PodcastManager')
const Scanner = require('../../../server/scanner/Scanner')
const { parsePodcastRssFeedXml } = require('../../../server/utils/podcastUtils')

describe('Podcast episode RSS artwork', () => {
  it('prefers item artwork, ignores non-images and never copies the show image to an episode', async () => {
    const { podcast } = await parsePodcastRssFeedXml(`<rss xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:media="http://search.yahoo.com/mrss/">
      <channel>
        <itunes:image href="https://example.org/show.jpg"/>
        <item><enclosure url="https://example.org/1.mp3"/><itunes:image href="https://example.org/1.jpg?a=1&amp;b=2"/><media:thumbnail url="https://example.org/thumb.jpg"/></item>
        <item><enclosure url="https://example.org/2.mp3"/><itunes:image href="file:///invalid"/><media:thumbnail url="https://example.org/2.png"/></item>
        <item><media:content type="audio/mpeg" url="https://example.org/3.mp3"/><media:content medium="image" url="https://example.org/3.jpg"/></item>
        <item><enclosure url="https://example.org/4.mp3"/><image><url>https://example.org/4.webp</url></image></item>
        <item><enclosure url="https://example.org/5.mp3"/><itunes:image href="javascript:invalid"/><media:content type="video/mp4" url="https://example.org/video"/></item>
        <item><enclosure url="https://example.org/6.mp3"/></item>
      </channel>
    </rss>`)
    expect(podcast.metadata.image).to.equal('https://example.org/show.jpg')
    expect(podcast.episodes.map((episode) => episode.imageUrl)).to.deep.equal(['https://example.org/1.jpg?a=1&b=2', 'https://example.org/2.png', 'https://example.org/3.jpg', 'https://example.org/4.webp', null, null])
  })

  describe('stored episodes', () => {
    let podcast
    const audioFile = { toJSON: () => ({ metadata: { filename: 'one.mp3' } }) }
    const imageUrl = 'https://example.org/one.jpg?signature=private'

    beforeEach(async () => {
      Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
      await Database.buildModels()
      podcast = await Database.podcastModel.create({ title: 'A podcast' })
    })

    afterEach(async () => {
      sinon.restore()
      await Database.sequelize.close()
    })

    it('saves the image on download and exposes only the server artwork URL', async () => {
      const episode = await Database.podcastEpisodeModel.createFromRssPodcastEpisode({ guid: 'one', imageUrl }, podcast.id, audioFile)
      await episode.reload()
      expect(episode.extraData).to.deep.equal({ guid: 'one', imageUrl })
      const json = episode.toOldJSON('item-id')
      expect(json.episodeImageUrl).to.include(episode.id)
      expect(JSON.stringify(json)).not.to.include('signature')
    })

    it('keeps unrelated metadata when attaching artwork from Quick Match', async () => {
      const episode = await Database.podcastEpisodeModel.create({ podcastId: podcast.id, extraData: { oldEpisodeId: 'old-id' } })
      await Scanner.updateEpisodeWithMatch(episode, { title: 'Match', imageUrl })
      await episode.reload()
      expect(episode.extraData).to.deep.equal({ oldEpisodeId: 'old-id', imageUrl })
    })

    it('refreshes old downloads on a feed check even when no episodes are new', async () => {
      const manager = new PodcastManager()
      const episode = await Database.podcastEpisodeModel.create({ podcastId: podcast.id, extraData: { guid: 'one' } })
      podcast.feedURL = 'https://example.org/feed.xml'
      podcast.podcastEpisodes = [episode]
      const xml = `<rss><channel><item>
        <guid>one</guid><pubDate>Mon, 01 Jan 2024 00:00:00 GMT</pubDate>
        <enclosure url="https://example.org/one.mp3"/><itunes:image href="https://example.org/one.jpg"/>
      </item></channel></rss>`
      sinon.stub(axios.defaults, 'adapter').value(async () => ({ data: Buffer.from(xml), headers: {}, status: 200 }))

      const originalTimeout = global.PodcastDownloadTimeout
      global.PodcastDownloadTimeout = 500
      try {
        const newEpisodes = await manager.checkPodcastForNewEpisodes({ media: podcast }, Date.UTC(2025, 0, 1))
        expect(newEpisodes).to.deep.equal([])
      } finally {
        global.PodcastDownloadTimeout = originalTimeout
      }
      expect(episode.toOldJSON('item-id').episodeImageUrl).to.include(episode.id)
      await episode.reload()
      expect(episode.extraData).to.deep.equal({ guid: 'one', imageUrl: 'https://example.org/one.jpg' })
    })

    it('backfills by GUID or enclosure, preserves missing episodes, and writes only changed artwork', async () => {
      const manager = new PodcastManager()
      const episodes = await Database.podcastEpisodeModel.bulkCreate([
        { podcastId: podcast.id, enclosureURL: 'old.mp3', extraData: { guid: 'one', oldEpisodeId: 'legacy' } },
        { podcastId: podcast.id, enclosureURL: 'two.mp3', extraData: null },
        { podcastId: podcast.id, enclosureURL: 'gone.mp3', extraData: { imageUrl } }
      ])
      const feed = [
        { guid: 'one', enclosure: { url: 'new.mp3' }, imageUrl },
        { guid: 'two', enclosure: { url: 'two.mp3' }, imageUrl: 'https://example.org/two.jpg' },
        { guid: 'other', enclosure: { url: 'old.mp3' }, imageUrl: null }
      ]
      await manager.syncEpisodeArtwork(episodes, feed)
      for (const episode of episodes) await episode.reload()
      expect(episodes[0].extraData).to.deep.equal({ guid: 'one', oldEpisodeId: 'legacy', imageUrl })
      expect(episodes[1].extraData).to.deep.equal({ imageUrl: 'https://example.org/two.jpg' })
      expect(episodes[2].extraData).to.deep.equal({ imageUrl })

      const transaction = sinon.spy(Database.sequelize, 'transaction')
      await manager.syncEpisodeArtwork(episodes, feed)
      sinon.assert.notCalled(transaction)

      feed[0].imageUrl = null
      feed[1].imageUrl = 'https://example.org/replacement.jpg'
      await manager.syncEpisodeArtwork(episodes, feed)
      expect(episodes[0].extraData).to.deep.equal({ guid: 'one', oldEpisodeId: 'legacy' })
      expect(episodes[1].extraData.imageUrl).to.equal('https://example.org/replacement.jpg')
    })
  })
})
