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
 * Create or upgrade the Audible tables so one user can link several accounts.
 * Safe to re-run. Also used at startup when an earlier single-account schema
 * was created by Sequelize sync before this migration ran.
 *
 * @param {import('sequelize').QueryInterface} queryInterface
 * @param {{ info: Function }} logger
 */
async function ensureAudibleSchema(queryInterface, logger) {
  const DataTypes = queryInterface.sequelize.Sequelize.DataTypes
  const sequelize = queryInterface.sequelize

  if (!(await queryInterface.tableExists('audibleUserSettings'))) {
    logger.info(`${loggerPrefix} creating table "audibleUserSettings"`)
    await queryInterface.createTable('audibleUserSettings', {
      userId: {
        type: DataTypes.UUID,
        primaryKey: true,
        references: { model: 'users', key: 'id' },
        onDelete: 'CASCADE'
      },
      enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
      intervalMinutes: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      pullTimeoutSeconds: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 3 },
      lastSyncAt: { type: DataTypes.BIGINT, allowNull: true },
      lastResult: { type: DataTypes.JSON, allowNull: true },
      createdAt: { type: DataTypes.DATE, allowNull: false },
      updatedAt: { type: DataTypes.DATE, allowNull: false }
    })
  }

  if (!(await queryInterface.tableExists('audibleAccounts'))) {
    logger.info(`${loggerPrefix} creating table "audibleAccounts"`)
    await queryInterface.createTable('audibleAccounts', accountColumns(DataTypes))
  } else {
    const columns = await queryInterface.describeTable('audibleAccounts')
    if (!columns.label) {
      logger.info(`${loggerPrefix} upgrading "audibleAccounts" to allow multiple accounts per user`)
      await upgradeLegacyAccounts(queryInterface, logger)
    }
  }

  if (!(await queryInterface.tableExists('audiblePendingLogins'))) {
    logger.info(`${loggerPrefix} creating table "audiblePendingLogins"`)
    await queryInterface.createTable('audiblePendingLogins', {
      userId: {
        type: DataTypes.UUID,
        primaryKey: true,
        references: { model: 'users', key: 'id' },
        onDelete: 'CASCADE'
      },
      label: { type: DataTypes.STRING, allowNull: true },
      payload: { type: DataTypes.TEXT, allowNull: false },
      expiresAt: { type: DataTypes.BIGINT, allowNull: false }
    })
  } else {
    const columns = await queryInterface.describeTable('audiblePendingLogins')
    if (!columns.label) {
      logger.info(`${loggerPrefix} adding label to "audiblePendingLogins"`)
      await queryInterface.addColumn('audiblePendingLogins', 'label', { type: DataTypes.STRING, allowNull: true })
    }
  }

  if (!(await queryInterface.tableExists('audibleAcrs'))) {
    logger.info(`${loggerPrefix} creating table "audibleAcrs"`)
    await queryInterface.createTable('audibleAcrs', acrColumns(DataTypes))
  } else {
    const columns = await queryInterface.describeTable('audibleAcrs')
    if (!columns.accountId) {
      logger.info(`${loggerPrefix} upgrading "audibleAcrs" to key by account and ASIN`)
      await upgradeLegacyAcrs(queryInterface, logger)
    }
  }

  // Touch sequelize so callers that only pass the interface still share one connection.
  void sequelize
}

function accountColumns(DataTypes) {
  return {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    label: { type: DataTypes.STRING, allowNull: false },
    marketplace: { type: DataTypes.STRING, allowNull: false },
    credentials: { type: DataTypes.TEXT, allowNull: false },
    enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    lastSyncAt: { type: DataTypes.BIGINT, allowNull: true },
    lastResult: { type: DataTypes.JSON, allowNull: true },
    createdAt: { type: DataTypes.DATE, allowNull: false },
    updatedAt: { type: DataTypes.DATE, allowNull: false },
    userId: {
      type: DataTypes.UUID,
      allowNull: false,
      references: { model: 'users', key: 'id' },
      onDelete: 'CASCADE'
    }
  }
}

function acrColumns(DataTypes) {
  return {
    accountId: {
      type: DataTypes.UUID,
      primaryKey: true,
      references: { model: 'audibleAccounts', key: 'id' },
      onDelete: 'CASCADE'
    },
    asin: { type: DataTypes.STRING, primaryKey: true },
    acr: { type: DataTypes.TEXT, allowNull: false }
  }
}

async function upgradeLegacyAccounts(queryInterface, logger) {
  const sequelize = queryInterface.sequelize
  const [rows] = await sequelize.query('SELECT * FROM "audibleAccounts"')
  const now = new Date().toISOString()
  for (const row of rows) {
    const [existing] = await sequelize.query('SELECT "userId" FROM "audibleUserSettings" WHERE "userId" = :userId', {
      replacements: { userId: row.userId }
    })
    if (!existing.length) {
      await sequelize.query(
        `INSERT INTO "audibleUserSettings" ("userId", "enabled", "intervalMinutes", "pullTimeoutSeconds", "lastSyncAt", "lastResult", "createdAt", "updatedAt")
         VALUES (:userId, :enabled, :intervalMinutes, :pullTimeoutSeconds, :lastSyncAt, :lastResult, :createdAt, :updatedAt)`,
        {
          replacements: {
            userId: row.userId,
            enabled: row.enabled ? 1 : 0,
            intervalMinutes: row.intervalMinutes || 0,
            pullTimeoutSeconds: row.pullTimeoutSeconds || 3,
            lastSyncAt: row.lastSyncAt || null,
            lastResult: row.lastResult || null,
            createdAt: row.createdAt || now,
            updatedAt: row.updatedAt || now
          }
        }
      )
    }
  }

  await sequelize.query('ALTER TABLE "audibleAccounts" RENAME TO "audibleAccounts_legacy"')
  await queryInterface.createTable('audibleAccounts', accountColumns(queryInterface.sequelize.Sequelize.DataTypes))
  for (const row of rows) {
    await sequelize.query(
      `INSERT INTO "audibleAccounts" ("id", "label", "marketplace", "credentials", "enabled", "lastSyncAt", "lastResult", "createdAt", "updatedAt", "userId")
       VALUES (:id, :label, :marketplace, :credentials, :enabled, :lastSyncAt, :lastResult, :createdAt, :updatedAt, :userId)`,
      {
        replacements: {
          id: row.id,
          label: String(row.marketplace || 'US').toUpperCase(),
          marketplace: row.marketplace,
          credentials: row.credentials,
          enabled: row.enabled ? 1 : 0,
          lastSyncAt: row.lastSyncAt || null,
          lastResult: row.lastResult || null,
          createdAt: row.createdAt || now,
          updatedAt: row.updatedAt || now,
          userId: row.userId
        }
      }
    )
  }
  await sequelize.query('DROP TABLE "audibleAccounts_legacy"')
  logger.info(`${loggerPrefix} upgraded ${rows.length} legacy Audible account(s)`)
}

async function upgradeLegacyAcrs(queryInterface, logger) {
  const sequelize = queryInterface.sequelize
  const [rows] = await sequelize.query('SELECT * FROM "audibleAcrs"')
  await sequelize.query('ALTER TABLE "audibleAcrs" RENAME TO "audibleAcrs_legacy"')
  await queryInterface.createTable('audibleAcrs', acrColumns(queryInterface.sequelize.Sequelize.DataTypes))
  for (const row of rows) {
    const [accounts] = await sequelize.query('SELECT "id" FROM "audibleAccounts" WHERE "userId" = :userId ORDER BY "createdAt" ASC LIMIT 1', {
      replacements: { userId: row.userId }
    })
    if (!accounts.length) continue
    await sequelize.query('INSERT INTO "audibleAcrs" ("accountId", "asin", "acr") VALUES (:accountId, :asin, :acr)', {
      replacements: { accountId: accounts[0].id, asin: row.asin, acr: row.acr }
    })
  }
  await sequelize.query('DROP TABLE "audibleAcrs_legacy"')
  logger.info(`${loggerPrefix} upgraded ${rows.length} legacy ACR cache row(s)`)
}

/**
 * @param {MigrationOptions} options
 */
async function up({ context: { queryInterface, logger } }) {
  logger.info(`${loggerPrefix} UPGRADE BEGIN: ${migrationName}`)
  await ensureAudibleSchema(queryInterface, logger)
  logger.info(`${loggerPrefix} UPGRADE END: ${migrationName}`)
}

/**
 * Drop the Audible tables. Existing library, progress, and user rows are left alone.
 *
 * @param {MigrationOptions} options
 */
async function down({ context: { queryInterface, logger } }) {
  logger.info(`${loggerPrefix} DOWNGRADE BEGIN: ${migrationName}`)

  for (const table of ['audibleAcrs', 'audiblePendingLogins', 'audibleAccounts', 'audibleUserSettings', 'audibleAccounts_legacy', 'audibleAcrs_legacy']) {
    if (await queryInterface.tableExists(table)) {
      logger.info(`${loggerPrefix} dropping table "${table}"`)
      await queryInterface.dropTable(table)
    } else {
      logger.info(`${loggerPrefix} table "${table}" does not exist`)
    }
  }

  logger.info(`${loggerPrefix} DOWNGRADE END: ${migrationName}`)
}

module.exports = { up, down, ensureAudibleSchema }
