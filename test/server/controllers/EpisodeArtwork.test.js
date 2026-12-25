const { expect } = require('chai')
const sinon = require('sinon')
const axios = require('axios').default
const Database = require('../../../server/Database')
const PodcastController = require('../../../server/controllers/PodcastController')
const EpisodeArtwork = require('../../../server/managers/EpisodeArtwork')
const CacheManager = require('../../../server/managers/CacheManager')

describe('Episode artwork delivery', () => {
  afterEach(() => sinon.restore())

  it('rejects credentials and unsafe redirect schemes', async () => {
    const get = sinon.stub(axios, 'get').resolves({ status: 302, headers: { location: 'file:///private' } })
    expect(await EpisodeArtwork.get('https://user:pass@example.org/a')).to.equal(null)
    sinon.assert.notCalled(get)
    expect(await EpisodeArtwork.get('https://example.org/redirect')).to.equal(false)
    sinon.assert.calledOnce(get)
    expect(get.firstCall.args[1]).to.include({ proxy: false, maxRedirects: 0 })
  })

  it('coalesces requests and caches failure for unsupported image formats', async () => {
    const get = sinon.stub(axios, 'get').resolves({ status: 200, headers: { 'content-type': 'image/svg+xml' }, data: Buffer.from('<svg/>') })
    const url = 'https://example.org/unsupported'
    expect(await Promise.all([EpisodeArtwork.get(url), EpisodeArtwork.get(url)])).to.deep.equal([false, false])
    expect(await EpisodeArtwork.get(url)).to.equal(false)
    sinon.assert.calledOnce(get)
  })

  describe('cover endpoint', () => {
    const id = '76ead549-b817-42f8-bb91-1fe7aa1688f7'
    const episodeId = '55defa8c-acb7-41e9-a47b-f0de39ee0f7e'
    let res, episode, get, fallback

    beforeEach(() => {
      episode = { id: episodeId, podcastId: 'show', extraData: { imageUrl: 'https://example.org/art.jpg' } }
      sinon.stub(Database, 'libraryItemModel').value({ findAll: async () => [{ id, isPodcast: true, media: { id: 'show' } }] })
      sinon.stub(Database, 'podcastEpisodeModel').value({ findAll: async () => [episode] })
      get = sinon.stub(EpisodeArtwork, 'get')
      fallback = sinon.stub(CacheManager, 'handleCoverCache')
      res = { sendStatus: sinon.spy(), set: sinon.stub().returnsThis(), type: sinon.stub().returnsThis(), send: sinon.spy() }
    })

    function request(allowed) {
      return PodcastController.getEpisodeCover({ params: { id, episodeId }, user: { checkCanAccessLibraryItem: () => allowed } }, res, (err) => {
        throw err
      })
    }

    it('checks library access and podcast membership before reading the cache', async () => {
      await request(false)
      sinon.assert.calledWith(res.sendStatus, 403)
      episode.podcastId = 'another-show'
      await request(true)
      sinon.assert.calledWith(res.sendStatus, 404)
      sinon.assert.notCalled(get)
      sinon.assert.notCalled(fallback)
    })

    it('serves the episode image privately', async () => {
      const bytes = Buffer.from('jpeg')
      get.resolves(bytes)
      await request(true)
      sinon.assert.calledWith(get, episode.extraData.imageUrl)
      sinon.assert.calledWith(res.set, 'Cache-Control', sinon.match(/^private/))
      sinon.assert.calledWith(res.type, 'image/jpeg')
      sinon.assert.calledWith(res.send, bytes)
      sinon.assert.notCalled(fallback)
    })

    it('uses the podcast cover on download failure', async () => {
      get.resolves(false)
      await request(true)
      sinon.assert.calledWith(fallback, res, id, { format: 'jpeg', width: 800 })
    })
  })
})
