/**
 * @typedef MigrationContext
 * @property {import('sequelize').QueryInterface} queryInterface - a Sequelize QueryInterface object.
 * @property {import('../Logger')} logger - a Logger object.
 *
 * @typedef MigrationOptions
 * @property {MigrationContext} context - an object containing the migration context.
 */

const migrationVersion = '2.40.0'
const migrationName = `${migrationVersion}-add-session-oidc-id-token`
const loggerPrefix = `[${migrationVersion} migration]`

/**
 * This migration script adds the oidcIdToken column to the sessions table.
 *
 * @param {MigrationOptions} options - an object containing the migration context.
 * @returns {Promise<void>} - A promise that resolves when the migration is complete.
 */
async function up({ context: { queryInterface, logger } }) {
  logger.info(`${loggerPrefix} UPGRADE BEGIN: ${migrationName}`)

  if (await queryInterface.tableExists('sessions')) {
    const tableDescription = await queryInterface.describeTable('sessions')

    if (!tableDescription.oidcIdToken) {
      logger.info(`${loggerPrefix} Adding oidcIdToken column to sessions table`)
      await queryInterface.addColumn('sessions', 'oidcIdToken', {
        type: queryInterface.sequelize.Sequelize.DataTypes.TEXT,
        allowNull: true
      })
    } else {
      logger.info(`${loggerPrefix} oidcIdToken column already exists in sessions table`)
    }
  } else {
    logger.info(`${loggerPrefix} sessions table does not exist`)
  }

  logger.info(`${loggerPrefix} UPGRADE END: ${migrationName}`)
}

/**
 * This migration script removes the oidcIdToken column from the sessions table.
 *
 * @param {MigrationOptions} options - an object containing the migration context.
 * @returns {Promise<void>} - A promise that resolves when the migration is complete.
 */
async function down({ context: { queryInterface, logger } }) {
  logger.info(`${loggerPrefix} DOWNGRADE BEGIN: ${migrationName}`)

  if (await queryInterface.tableExists('sessions')) {
    const tableDescription = await queryInterface.describeTable('sessions')

    if (tableDescription.oidcIdToken) {
      logger.info(`${loggerPrefix} Removing oidcIdToken column from sessions table`)
      await queryInterface.removeColumn('sessions', 'oidcIdToken')
    } else {
      logger.info(`${loggerPrefix} oidcIdToken column does not exist in sessions table`)
    }
  } else {
    logger.info(`${loggerPrefix} sessions table does not exist`)
  }

  logger.info(`${loggerPrefix} DOWNGRADE END: ${migrationName}`)
}

module.exports = { up, down }
