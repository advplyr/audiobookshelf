const { DataTypes, Model, Op } = require('sequelize')
const { encryptString, decryptString } = require('../audibleSync/crypto')
const { DEFAULT_PULL_TIMEOUT_SECONDS } = require('../audibleSync/constants')

/**
 * One Audible link per user. Tokens and the device private key are stored as
 * AES-256-GCM ciphertext and are omitted from JSON.
 */
class AudibleAccount extends Model {
  /**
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
        modelName: 'audibleAccount',
        tableName: 'audibleAccounts',
        indexes: [
          {
            unique: true,
            fields: ['userId']
          }
        ]
      }
    )

    const { user } = sequelize.models
    user.hasOne(AudibleAccount, { foreignKey: 'userId', onDelete: 'CASCADE' })
    AudibleAccount.belongsTo(user, { foreignKey: 'userId' })
  }

  toJSON() {
    const values = { ...this.get({ plain: true }) }
    delete values.credentials
    return values
  }

  /**
   * @param {string} userId
   * @param {Buffer} key
   * @returns {Promise<object|null>}
   */
  static async loadPlain(userId, key) {
    const row = await this.findOne({ where: { userId } })
    if (!row) return null
    const credentials = JSON.parse(decryptString(key, row.credentials))
    const pullTimeoutSeconds = Number(row.pullTimeoutSeconds)
    return {
      id: row.id,
      userId,
      marketplace: row.marketplace,
      enabled: !!row.enabled,
      intervalMinutes: Number(row.intervalMinutes) || 0,
      pullTimeoutSeconds: pullTimeoutSeconds > 0 ? pullTimeoutSeconds : DEFAULT_PULL_TIMEOUT_SECONDS,
      lastSyncAt: row.lastSyncAt ? Number(row.lastSyncAt) : 0,
      lastResult: row.lastResult || null,
      credentials
    }
  }

  /**
   * @param {object} account
   * @param {Buffer} key
   */
  static async savePlain(account, key) {
    const credentials = encryptString(key, JSON.stringify(account.credentials))
    const values = {
      marketplace: account.marketplace,
      credentials,
      enabled: !!account.enabled,
      intervalMinutes: Number(account.intervalMinutes) || 0,
      pullTimeoutSeconds: account.pullTimeoutSeconds > 0 ? account.pullTimeoutSeconds : DEFAULT_PULL_TIMEOUT_SECONDS,
      lastSyncAt: account.lastSyncAt ? account.lastSyncAt : null,
      lastResult: account.lastResult || null
    }
    const existing = await this.findOne({ where: { userId: account.userId } })
    if (existing) {
      await existing.update(values)
      return existing
    }
    return this.create({ ...values, userId: account.userId })
  }

  /**
   * Enabled accounts whose scheduled sweep is not Off.
   * @param {Buffer} key
   * @returns {Promise<object[]>}
   */
  static async listSweepAccounts(key) {
    const rows = await this.findAll({
      where: {
        enabled: true,
        intervalMinutes: { [Op.gt]: 0 }
      }
    })
    const accounts = []
    for (const row of rows) {
      const plain = await this.loadPlain(row.userId, key)
      if (plain) accounts.push(plain)
    }
    return accounts
  }
}

module.exports = AudibleAccount
