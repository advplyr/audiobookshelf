const { DataTypes, Model } = require('sequelize')
const { encryptString, decryptString } = require('../audibleSync/crypto')

/**
 * In-progress PKCE login. The verifier and device serial are encrypted and
 * deleted as soon as the redirect is exchanged or the login expires.
 * A new connect replaces any login already in progress for that user.
 */
class AudiblePendingLogin extends Model {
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
        label: {
          type: DataTypes.STRING,
          allowNull: true
        },
        payload: {
          type: DataTypes.TEXT,
          allowNull: false
        },
        expiresAt: {
          type: DataTypes.BIGINT,
          allowNull: false
        }
      },
      {
        sequelize,
        modelName: 'audiblePendingLogin',
        tableName: 'audiblePendingLogins',
        timestamps: false
      }
    )

    const { user } = sequelize.models
    user.hasOne(AudiblePendingLogin, { foreignKey: 'userId', onDelete: 'CASCADE' })
    AudiblePendingLogin.belongsTo(user, { foreignKey: 'userId' })
  }

  toJSON() {
    const values = { ...this.get({ plain: true }) }
    delete values.payload
    return values
  }

  /**
   * @param {string} userId
   * @param {{ marketplace: string, serial: string, verifier: string, label: string }} pending
   * @param {number} expiresAt
   * @param {Buffer} key
   */
  static async put(userId, pending, expiresAt, key) {
    const payload = encryptString(key, JSON.stringify(pending))
    const existing = await this.findByPk(userId)
    if (existing) {
      await existing.update({ payload, expiresAt, label: pending.label || null })
      return existing
    }
    return this.create({ userId, payload, expiresAt, label: pending.label || null })
  }

  /**
   * Read and delete the pending login. Expired logins are discarded.
   * @param {string} userId
   * @param {number} nowMs
   * @param {Buffer} key
   */
  static async take(userId, nowMs, key) {
    const row = await this.findByPk(userId)
    if (!row) {
      const error = new Error('No Audible login is in progress')
      error.statusCode = 400
      throw error
    }
    await row.destroy()
    if (Number(row.expiresAt) < nowMs) {
      const error = new Error('Audible login expired; start connect again')
      error.statusCode = 400
      throw error
    }
    const pending = JSON.parse(decryptString(key, row.payload))
    if (!pending.label && row.label) pending.label = row.label
    return pending
  }
}

module.exports = AudiblePendingLogin
