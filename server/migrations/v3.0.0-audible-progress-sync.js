/**
 * @typedef MigrationContext
 * @property {import('sequelize').QueryInterface} queryInterface
 * @property {import('../Logger')} logger
 *
 * @typedef MigrationOptions
 * @property {MigrationContext} context
 */

const migrationVersion = '3.0.0'
const migrationName = `${migrationVersion}-audible-progress-sync`
const loggerPrefix = `[${migrationVersion} migration]`

/**
 * Per-user Audible credentials, pending PKCE logins, and the ACR cache.
 * Credentials are ciphertext; this migration only adds tables and is safe to re-run.
 *
 * @param {MigrationOptions} options
 */
async function up({ context: { queryInterface, logger } }) {
  logger.info(`${loggerPrefix} UPGRADE BEGIN: ${migrationName}`)
  const DataTypes = queryInterface.sequelize.Sequelize.DataTypes

  if (await queryInterface.tableExists('audibleAccounts')) {
    logger.info(`${loggerPrefix} table "audibleAccounts" already exists`)
  } else {
    logger.info(`${loggerPrefix} creating table "audibleAccounts"`)
    await queryInterface.createTable('audibleAccounts', {
      id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true
      },
      marketplace: {
        type: DataTypes.STRING,
        allowNull: false
      },
      credentials: {
        type: DataTypes.TEXT,
        allowNull: false
      },
      enabled: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true
      },
      intervalMinutes: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0
      },
      pullTimeoutSeconds: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 3
      },
      lastSyncAt: {
        type: DataTypes.BIGINT,
        allowNull: true
      },
      lastResult: {
        type: DataTypes.JSON,
        allowNull: true
      },
      createdAt: {
        type: DataTypes.DATE,
        allowNull: false
      },
      updatedAt: {
        type: DataTypes.DATE,
        allowNull: false
      },
      userId: {
        type: DataTypes.UUID,
        allowNull: false,
        unique: true,
        references: { model: 'users', key: 'id' },
        onDelete: 'CASCADE'
      }
    })
    logger.info(`${loggerPrefix} created table "audibleAccounts"`)
  }

  if (await queryInterface.tableExists('audiblePendingLogins')) {
    logger.info(`${loggerPrefix} table "audiblePendingLogins" already exists`)
  } else {
    logger.info(`${loggerPrefix} creating table "audiblePendingLogins"`)
    await queryInterface.createTable('audiblePendingLogins', {
      userId: {
        type: DataTypes.UUID,
        primaryKey: true,
        references: { model: 'users', key: 'id' },
        onDelete: 'CASCADE'
      },
      payload: {
        type: DataTypes.TEXT,
        allowNull: false
      },
      expiresAt: {
        type: DataTypes.BIGINT,
        allowNull: false
      }
    })
    logger.info(`${loggerPrefix} created table "audiblePendingLogins"`)
  }

  if (await queryInterface.tableExists('audibleAcrs')) {
    logger.info(`${loggerPrefix} table "audibleAcrs" already exists`)
  } else {
    logger.info(`${loggerPrefix} creating table "audibleAcrs"`)
    await queryInterface.createTable('audibleAcrs', {
      userId: {
        type: DataTypes.UUID,
        primaryKey: true,
        references: { model: 'users', key: 'id' },
        onDelete: 'CASCADE'
      },
      asin: {
        type: DataTypes.STRING,
        primaryKey: true
      },
      acr: {
        type: DataTypes.TEXT,
        allowNull: false
      }
    })
    logger.info(`${loggerPrefix} created table "audibleAcrs"`)
  }

  logger.info(`${loggerPrefix} UPGRADE END: ${migrationName}`)
}

/**
 * Drop the Audible tables. Existing library, progress, and user rows are left alone.
 *
 * @param {MigrationOptions} options
 */
async function down({ context: { queryInterface, logger } }) {
  logger.info(`${loggerPrefix} DOWNGRADE BEGIN: ${migrationName}`)

  for (const table of ['audibleAcrs', 'audiblePendingLogins', 'audibleAccounts']) {
    if (await queryInterface.tableExists(table)) {
      logger.info(`${loggerPrefix} dropping table "${table}"`)
      await queryInterface.dropTable(table)
    } else {
      logger.info(`${loggerPrefix} table "${table}" does not exist`)
    }
  }

  logger.info(`${loggerPrefix} DOWNGRADE END: ${migrationName}`)
}

module.exports = { up, down }
