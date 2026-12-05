const { DataTypes, Model } = require('sequelize')

/**
 * Snapshot of an episode as it appeared in a podcast RSS feed.
 *
 * This is deliberately separate from `podcastEpisodes` (which tracks downloaded files):
 * a `podcastEpisodes` row is treated as "already owned" by
 * `Podcast.checkHasEpisodeByFeedEpisode()`, so cached feed items living in that table
 * would suppress future downloads. Rows here are never deleted when they drop out of
 * the feed (feeds rotate old items out) so the catalogue remains browsable.
 */
class PodcastFeedEpisode extends Model {
  constructor(values, options) {
    super(values, options)

    /** @type {string} */
    this.id
    /** @type {string} */
    this.podcastId
    /** @type {string} */
    this.guid
    /** @type {string} */
    this.enclosureURL
    /** @type {BigInt} */
    this.enclosureSize
    /** @type {string} */
    this.enclosureType
    /** @type {string} */
    this.title
    /** @type {string} */
    this.subtitle
    /** @type {string} */
    this.description
    /** @type {Date} */
    this.publishedAt
    /** @type {string} */
    this.season
    /** @type {string} */
    this.episode
    /** @type {string} */
    this.episodeType
    /** @type {number} - duration in seconds */
    this.duration
    /** @type {string} - set when a downloaded podcastEpisodes row exists for this feed item */
    this.podcastEpisodeId
    /** @type {Date} */
    this.createdAt
    /** @type {Date} */
    this.updatedAt
  }

  /**
   * Initialize model
   * @param {import('../Database').sequelize} sequelize
   */
  static init(sequelize) {
    super.init(
      {
        id: {
          type: DataTypes.UUID,
          defaultValue: DataTypes.UUIDV4,
          primaryKey: true
        },
        guid: DataTypes.STRING,
        enclosureURL: {
          type: DataTypes.STRING,
          allowNull: false
        },
        enclosureSize: DataTypes.BIGINT,
        enclosureType: DataTypes.STRING,
        title: DataTypes.STRING,
        subtitle: DataTypes.STRING,
        description: DataTypes.TEXT,
        publishedAt: DataTypes.DATE,
        season: DataTypes.STRING,
        episode: DataTypes.STRING,
        episodeType: DataTypes.STRING,
        duration: DataTypes.INTEGER,
        podcastEpisodeId: DataTypes.UUID
      },
      {
        sequelize,
        modelName: 'podcastFeedEpisode',
        indexes: [
          {
            name: 'podcast_feed_episodes_podcast_id_enclosure_url',
            unique: true,
            fields: ['podcastId', 'enclosureURL']
          },
          {
            name: 'podcast_feed_episodes_podcast_id_published_at',
            fields: ['podcastId', 'publishedAt']
          },
          {
            name: 'podcast_feed_episodes_podcast_episode_id',
            fields: ['podcastEpisodeId']
          }
        ]
      }
    )

    const { podcast } = sequelize.models
    podcast.hasMany(PodcastFeedEpisode, {
      onDelete: 'CASCADE'
    })
    PodcastFeedEpisode.belongsTo(podcast)
  }
}

module.exports = PodcastFeedEpisode
