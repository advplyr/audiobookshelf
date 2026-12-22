const { DataTypes, Model } = require('sequelize')

/**
 * Per-user Audible content reference (ACR) cache. An ACR is required to push a
 * position; it is not a credential, but it is still scoped to the user who owns it.
 */
class AudibleAcr extends Model {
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
        asin: {
          type: DataTypes.STRING,
          primaryKey: true
        },
        acr: {
          type: DataTypes.TEXT,
          allowNull: false
        }
      },
      {
        sequelize,
        modelName: 'audibleAcr',
        tableName: 'audibleAcrs',
        timestamps: false
      }
    )

    const { user } = sequelize.models
    user.hasMany(AudibleAcr, { foreignKey: 'userId', onDelete: 'CASCADE' })
    AudibleAcr.belongsTo(user, { foreignKey: 'userId' })
  }

  /**
   * @param {string} userId
   * @param {string} asin
   * @returns {Promise<string>}
   */
  static async cached(userId, asin) {
    const row = await this.findOne({ where: { userId, asin } })
    return row?.acr || ''
  }

  /**
   * @param {string} userId
   * @param {string} asin
   * @param {string} acr
   */
  static async put(userId, asin, acr) {
    if (!acr) return
    const existing = await this.findOne({ where: { userId, asin } })
    if (existing) {
      if (existing.acr !== acr) await existing.update({ acr })
      return
    }
    await this.create({ userId, asin, acr })
  }

  /**
   * @param {string} userId
   */
  static async removeForUser(userId) {
    await this.destroy({ where: { userId } })
  }
}

module.exports = AudibleAcr
