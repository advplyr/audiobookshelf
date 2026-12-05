/**
 * @typedef MigrationContext
 * @property {import('sequelize').QueryInterface} queryInterface - a Sequelize QueryInterface object.
 * @property {import('../Logger')} logger - a Logger object.
 *
 * @typedef MigrationOptions
 * @property {MigrationContext} context - an object containing the migration context.
 */

const migrationVersion = '2.39.0'
const migrationName = `${migrationVersion}-add-podcast-feed-episodes`
const loggerPrefix = `[${migrationVersion} migration]`

const tableName = 'podcastFeedEpisodes'

const indexes = [
  {
    name: 'podcast_feed_episodes_podcast_id_enclosure_url',
    unique: true,
    fields: ['podcastId', 'enclosureURL']
  },
  {
    name: 'podcast_feed_episodes_podcast_id_published_at',
    unique: false,
    fields: ['podcastId', 'publishedAt']
  },
  {
    name: 'podcast_feed_episodes_podcast_episode_id',
    unique: false,
    fields: ['podcastEpisodeId']
  }
]

/**
 * This upward migration creates the podcastFeedEpisodes table and its indexes.
 *
 * The table caches the RSS item list for each podcast. It is intentionally separate from
 * the podcastEpisodes table, which only tracks downloaded episode files.
 *
 * @param {MigrationOptions} options - an object containing the migration context.
 * @returns {Promise<void>} - A promise that resolves when the migration is complete.
 */
async function up({ context: { queryInterface, logger } }) {
  logger.info(`${loggerPrefix} UPGRADE BEGIN: ${migrationName}`)

  if (await queryInterface.tableExists(tableName)) {
    logger.info(`${loggerPrefix} table "${tableName}" already exists`)
  } else {
    logger.info(`${loggerPrefix} creating table "${tableName}"`)
    const DataTypes = queryInterface.sequelize.Sequelize.DataTypes
    await queryInterface.createTable(tableName, {
      id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true
      },
      podcastId: {
        type: DataTypes.UUID,
        allowNull: false,
        references: {
          model: {
            tableName: 'podcasts'
          },
          key: 'id'
        },
        onDelete: 'CASCADE'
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
      podcastEpisodeId: DataTypes.UUID,
      createdAt: {
        type: DataTypes.DATE,
        allowNull: false
      },
      updatedAt: {
        type: DataTypes.DATE,
        allowNull: false
      }
    })
    logger.info(`${loggerPrefix} created table "${tableName}"`)
  }

  const existingIndexes = await queryInterface.showIndex(tableName)
  for (const index of indexes) {
    if (existingIndexes.some((existingIndex) => existingIndex.name === index.name)) {
      logger.info(`${loggerPrefix} index "${index.name}" already exists`)
    } else {
      logger.info(`${loggerPrefix} creating index "${index.name}"`)
      await queryInterface.addIndex(tableName, index.fields, {
        name: index.name,
        unique: index.unique
      })
    }
  }

  logger.info(`${loggerPrefix} UPGRADE END: ${migrationName}`)
}

/**
 * This downward migration drops the podcastFeedEpisodes table.
 *
 * The cached feed data is re-derivable from the podcast RSS feeds.
 *
 * @param {MigrationOptions} options - an object containing the migration context.
 * @returns {Promise<void>} - A promise that resolves when the migration is complete.
 */
async function down({ context: { queryInterface, logger } }) {
  logger.info(`${loggerPrefix} DOWNGRADE BEGIN: ${migrationName}`)

  if (await queryInterface.tableExists(tableName)) {
    logger.info(`${loggerPrefix} dropping table "${tableName}"`)
    await queryInterface.dropTable(tableName)
    logger.info(`${loggerPrefix} dropped table "${tableName}"`)
  } else {
    logger.info(`${loggerPrefix} table "${tableName}" does not exist`)
  }

  logger.info(`${loggerPrefix} DOWNGRADE END: ${migrationName}`)
}

module.exports = { up, down }
