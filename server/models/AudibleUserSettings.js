const { DataTypes, Model, Op } = require('sequelize')
const { DEFAULT_INTERVAL_MINUTES, DEFAULT_PULL_TIMEOUT_SECONDS } = require('../audibleSync/constants')

/**
 * User-level Audible sync settings. Linked accounts live in audibleAccounts.
 */
class AudibleUserSettings extends Model {
  /**
   * @param {import('../Database').sequelize} sequelize
   */
  static init(sequelize) {
    super.init(
      {
        userId: {
          type: DataTypes.UUID,
          primaryKey: true
        },
        enabled: {
          type: DataTypes.BOOLEAN,
          allowNull: false,
          defaultValue: true
        },
        intervalMinutes: {
          type: DataTypes.INTEGER,
          allowNull: false,
          defaultValue: DEFAULT_INTERVAL_MINUTES
        },
        pullTimeoutSeconds: {
          type: DataTypes.INTEGER,
          allowNull: false,
          defaultValue: DEFAULT_PULL_TIMEOUT_SECONDS
        },
        lastSyncAt: {
          type: DataTypes.BIGINT,
          allowNull: true
        },
        lastResult: {
          type: DataTypes.JSON,
          allowNull: true
        }
      },
      {
        sequelize,
        modelName: 'audibleUserSettings',
        tableName: 'audibleUserSettings'
      }
    )

    const { user } = sequelize.models
    user.hasOne(AudibleUserSettings, { foreignKey: 'userId', onDelete: 'CASCADE' })
    AudibleUserSettings.belongsTo(user, { foreignKey: 'userId' })
  }

  /**
   * @param {string} userId
   * @returns {Promise<object>}
   */
  static async loadOrDefault(userId) {
    const row = await this.findByPk(userId)
    if (!row) {
      return {
        userId,
        enabled: true,
        intervalMinutes: DEFAULT_INTERVAL_MINUTES,
        pullTimeoutSeconds: DEFAULT_PULL_TIMEOUT_SECONDS,
        lastSyncAt: 0,
        lastResult: null
      }
    }
    const pullTimeoutSeconds = Number(row.pullTimeoutSeconds)
    return {
      userId,
      enabled: !!row.enabled,
      intervalMinutes: Number(row.intervalMinutes) || 0,
      pullTimeoutSeconds: pullTimeoutSeconds > 0 ? pullTimeoutSeconds : DEFAULT_PULL_TIMEOUT_SECONDS,
      lastSyncAt: row.lastSyncAt ? Number(row.lastSyncAt) : 0,
      lastResult: row.lastResult || null
    }
  }

  /**
   * @param {object} settings
   */
  static async save(settings) {
    const values = {
      enabled: !!settings.enabled,
      intervalMinutes: Number(settings.intervalMinutes) || 0,
      pullTimeoutSeconds: settings.pullTimeoutSeconds > 0 ? settings.pullTimeoutSeconds : DEFAULT_PULL_TIMEOUT_SECONDS,
      lastSyncAt: settings.lastSyncAt ? settings.lastSyncAt : null,
      lastResult: settings.lastResult || null
    }
    const existing = await this.findByPk(settings.userId)
    if (existing) {
      await existing.update(values)
      return existing
    }
    return this.create({ ...values, userId: settings.userId })
  }

  /**
   * Users whose scheduled sweep is on.
   * @returns {Promise<object[]>}
   */
  static async listSweepUsers() {
    const rows = await this.findAll({
      where: {
        enabled: true,
        intervalMinutes: { [Op.gt]: 0 }
      }
    })
    return rows.map((row) => ({
      userId: row.userId,
      enabled: !!row.enabled,
      intervalMinutes: Number(row.intervalMinutes) || 0,
      lastSyncAt: row.lastSyncAt ? Number(row.lastSyncAt) : 0
    }))
  }
}

module.exports = AudibleUserSettings
