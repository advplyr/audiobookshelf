const { DataTypes, Model } = require('sequelize')
const { encryptString, decryptString } = require('../audibleSync/crypto')

/**
 * One linked Audible login. A user may have several. Tokens and the device
 * private key are stored as AES-256-GCM ciphertext and omitted from JSON.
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
        label: {
          type: DataTypes.STRING,
          allowNull: false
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
        indexes: [{ fields: ['userId'] }]
      }
    )

    const { user } = sequelize.models
    user.hasMany(AudibleAccount, { foreignKey: 'userId', onDelete: 'CASCADE' })
    AudibleAccount.belongsTo(user, { foreignKey: 'userId' })
  }

  toJSON() {
    const values = { ...this.get({ plain: true }) }
    delete values.credentials
    return values
  }

  /**
   * @param {import('./AudibleAccount')} row
   * @param {Buffer} key
   */
  static plainFromRow(row, key) {
    return {
      id: row.id,
      userId: row.userId,
      label: row.label,
      marketplace: row.marketplace,
      enabled: !!row.enabled,
      lastSyncAt: row.lastSyncAt ? Number(row.lastSyncAt) : 0,
      lastResult: row.lastResult || null,
      credentials: JSON.parse(decryptString(key, row.credentials))
    }
  }

  /**
   * @param {string} userId
   * @param {Buffer} key
   * @returns {Promise<object[]>}
   */
  static async listPlain(userId, key) {
    const rows = await this.findAll({ where: { userId }, order: [['createdAt', 'ASC']] })
    return rows.map((row) => this.plainFromRow(row, key))
  }

  /**
   * @param {string} userId
   * @param {string} accountId
   * @param {Buffer} key
   * @returns {Promise<object|null>}
   */
  static async loadOwned(userId, accountId, key) {
    const row = await this.findOne({ where: { id: accountId, userId } })
    if (!row) return null
    return this.plainFromRow(row, key)
  }

  /**
   * @param {object} account
   * @param {Buffer} key
   */
  static async savePlain(account, key) {
    const credentials = encryptString(key, JSON.stringify(account.credentials))
    const values = {
      label: account.label,
      marketplace: account.marketplace,
      credentials,
      enabled: !!account.enabled,
      lastSyncAt: account.lastSyncAt ? account.lastSyncAt : null,
      lastResult: account.lastResult || null
    }
    if (account.id) {
      const existing = await this.findOne({ where: { id: account.id, userId: account.userId } })
      if (existing) {
        await existing.update(values)
        return existing
      }
    }
    return this.create({ ...values, userId: account.userId })
  }
}

module.exports = AudibleAccount
