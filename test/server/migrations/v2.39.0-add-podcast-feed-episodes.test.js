const chai = require('chai')
const sinon = require('sinon')
const { expect } = chai

const { DataTypes, Sequelize } = require('sequelize')
const Logger = require('../../../server/Logger')

const { up, down } = require('../../../server/migrations/v2.39.0-add-podcast-feed-episodes')

describe('Migration v2.39.0-add-podcast-feed-episodes', () => {
  let sequelize
  let queryInterface

  const context = () => ({ context: { queryInterface, logger: Logger } })

  beforeEach(async () => {
    sinon.stub(Logger, 'info')
    sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    queryInterface = sequelize.getQueryInterface()

    await queryInterface.createTable('podcasts', {
      id: { type: DataTypes.UUID, allowNull: false, primaryKey: true, unique: true },
      title: { type: DataTypes.STRING, allowNull: false }
    })
  })

  afterEach(async () => {
    sinon.restore()
    await sequelize.close()
  })

  describe('up', () => {
    it('should create the podcastFeedEpisodes table with the expected columns', async () => {
      await up(context())

      expect(await queryInterface.tableExists('podcastFeedEpisodes')).to.be.true

      const table = await queryInterface.describeTable('podcastFeedEpisodes')
      expect(Object.keys(table)).to.have.members([
        'id',
        'podcastId',
        'guid',
        'enclosureURL',
        'enclosureSize',
        'enclosureType',
        'title',
        'subtitle',
        'description',
        'publishedAt',
        'season',
        'episode',
        'episodeType',
        'duration',
        'podcastEpisodeId',
        'createdAt',
        'updatedAt'
      ])
      expect(table.id.primaryKey).to.be.true
      expect(table.podcastId.allowNull).to.be.false
      expect(table.enclosureURL.allowNull).to.be.false
      expect(table.podcastEpisodeId.allowNull).to.be.true
    })

    it('should create the three indexes', async () => {
      await up(context())

      const indexes = (await queryInterface.showIndex('podcastFeedEpisodes')).filter((index) => !index.name.startsWith('sqlite_autoindex'))
      expect(indexes.map((index) => index.name)).to.have.members([
        'podcast_feed_episodes_podcast_id_enclosure_url',
        'podcast_feed_episodes_podcast_id_published_at',
        'podcast_feed_episodes_podcast_episode_id'
      ])

      const uniqueIndex = indexes.find((index) => index.name === 'podcast_feed_episodes_podcast_id_enclosure_url')
      expect(uniqueIndex.unique).to.be.true
      expect(uniqueIndex.fields.map((field) => field.attribute)).to.deep.equal(['podcastId', 'enclosureURL'])

      const publishedAtIndex = indexes.find((index) => index.name === 'podcast_feed_episodes_podcast_id_published_at')
      expect(publishedAtIndex.unique).to.be.false
      expect(publishedAtIndex.fields.map((field) => field.attribute)).to.deep.equal(['podcastId', 'publishedAt'])

      const podcastEpisodeIndex = indexes.find((index) => index.name === 'podcast_feed_episodes_podcast_episode_id')
      expect(podcastEpisodeIndex.unique).to.be.false
      expect(podcastEpisodeIndex.fields.map((field) => field.attribute)).to.deep.equal(['podcastEpisodeId'])
    })

    it('should be idempotent', async () => {
      await up(context())
      await up(context())

      expect(await queryInterface.tableExists('podcastFeedEpisodes')).to.be.true
      const indexes = (await queryInterface.showIndex('podcastFeedEpisodes')).filter((index) => !index.name.startsWith('sqlite_autoindex'))
      expect(indexes).to.have.lengthOf(3)
    })
  })

  describe('down', () => {
    it('should drop the podcastFeedEpisodes table', async () => {
      await up(context())
      await down(context())

      expect(await queryInterface.tableExists('podcastFeedEpisodes')).to.be.false
    })

    it('should be idempotent', async () => {
      await up(context())
      await down(context())
      await down(context())

      expect(await queryInterface.tableExists('podcastFeedEpisodes')).to.be.false
    })

    it('should be followed by a successful up migration', async () => {
      await up(context())
      await down(context())
      await up(context())

      expect(await queryInterface.tableExists('podcastFeedEpisodes')).to.be.true
      const indexes = (await queryInterface.showIndex('podcastFeedEpisodes')).filter((index) => !index.name.startsWith('sqlite_autoindex'))
      expect(indexes).to.have.lengthOf(3)
    })
  })
})
