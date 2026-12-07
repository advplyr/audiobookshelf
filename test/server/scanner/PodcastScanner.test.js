const { expect } = require('chai')
const sinon = require('sinon')

const Logger = require('../../../server/Logger')
const PodcastScanner = require('../../../server/scanner/PodcastScanner')
const PodcastEpisode = require('../../../server/models/PodcastEpisode')
const abmetadataGenerator = require('../../../server/utils/generators/abmetadataGenerator')

describe('Podcast episode metadata file', () => {
  const libraryScan = { addLog: () => {} }

  beforeEach(() => {
    sinon.stub(Logger, 'warn')
  })

  afterEach(() => {
    sinon.restore()
  })

  describe('abmetadataGenerator.parseJson', () => {
    it('parses podcast episodes and drops episodes without a title', () => {
      const text = JSON.stringify({
        title: 'Podcast',
        episodes: [{ title: 'Episode 1', season: 2, episode: '5', guid: 'abc' }, { description: 'no title' }]
      })

      const metadata = abmetadataGenerator.parseJson(text, 'podcast')

      expect(metadata.episodes).to.have.length(1)
      expect(metadata.episodes[0]).to.include({ title: 'Episode 1', season: '2', episode: '5', guid: 'abc', description: null })
    })

    it('ignores episodes that are not an array', () => {
      const metadata = abmetadataGenerator.parseJson(JSON.stringify({ title: 'Podcast', episodes: 'bad' }), 'podcast')

      expect(metadata).to.not.have.property('episodes')
    })
  })

  describe('PodcastEpisode.toMetadataFileEpisodes', () => {
    it('sorts oldest first and includes guid from extraData', () => {
      const episodes = [
        { title: 'Newer', publishedAt: new Date(2000), extraData: { guid: 'b' } },
        { title: 'Older', publishedAt: new Date(1000), extraData: {} }
      ]

      const result = PodcastEpisode.toMetadataFileEpisodes(episodes)

      expect(result.map((ep) => ep.title)).to.deep.equal(['Older', 'Newer'])
      expect(result[0].guid).to.equal(null)
      expect(result[1].guid).to.equal('b')
    })
  })

  describe('PodcastScanner.setEpisodeMetadataFromMetadataFile', () => {
    it('fills empty fields matching by guid then title and removes episodes from podcast metadata', () => {
      const byGuid = { title: 'Renamed file', extraData: { guid: 'g1' }, description: null, season: null }
      const byTitle = { title: ' episode two ', extraData: {}, description: 'Existing', pubDate: null }
      const noMatch = { title: 'Unknown', extraData: {} }
      const podcastMetadata = {
        title: 'Podcast',
        episodes: [
          { title: 'Episode One', guid: 'g1', description: 'From file', season: '1' },
          { title: 'Episode Two', guid: 'g2', description: 'Should not overwrite', pubDate: 'Tue, 01 Oct 2024 10:00:00 GMT' }
        ]
      }

      const updated = PodcastScanner.setEpisodeMetadataFromMetadataFile([byGuid, byTitle, noMatch], podcastMetadata, libraryScan)

      expect(updated).to.deep.equal([byGuid, byTitle])
      expect(podcastMetadata).to.not.have.property('episodes')

      expect(byGuid.title).to.equal('Renamed file')
      expect(byGuid.description).to.equal('From file')
      expect(byGuid.season).to.equal('1')

      expect(byTitle.description).to.equal('Existing')
      expect(byTitle.pubDate).to.equal('Tue, 01 Oct 2024 10:00:00 GMT')
      expect(byTitle.publishedAt).to.equal(Date.UTC(2024, 9, 1, 10))
      expect(byTitle.extraData.guid).to.equal('g2')
    })

    it('returns no updates when metadata file has no episodes', () => {
      const podcastMetadata = { title: 'Podcast' }

      const updated = PodcastScanner.setEpisodeMetadataFromMetadataFile([{ title: 'Episode' }], podcastMetadata, libraryScan)

      expect(updated).to.deep.equal([])
    })
  })
})
