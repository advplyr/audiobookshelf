const { DataTypes, Model } = require('sequelize')

/**
 * Audible content reference (ACR) cache, keyed by linked account and ASIN.
 * An ACR is required to push a position.
 */
class AudibleAcr extends Model {
  /**
   * @param {import('../Database').sequelize} sequelize
   */
  static init(sequelize) {
    super.init(
      {
        accountId: {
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

    const { audibleAccount } = sequelize.models
    audibleAccount.hasMany(AudibleAcr, { foreignKey: 'accountId', onDelete: 'CASCADE' })
    AudibleAcr.belongsTo(audibleAccount, { foreignKey: 'accountId' })
  }

  /**
   * @param {string} accountId
   * @param {string} asin
   * @returns {Promise<string>}
   */
  static async cached(accountId, asin) {
    const row = await this.findOne({ where: { accountId, asin } })
    return row?.acr || ''
  }

  /**
   * @param {string} accountId
   * @param {string} asin
   * @param {string} acr
   */
  static async put(accountId, asin, acr) {
    if (!acr) return
    const existing = await this.findOne({ where: { accountId, asin } })
    if (existing) {
      if (existing.acr !== acr) await existing.update({ acr })
      return
    }
    await this.create({ accountId, asin, acr })
  }

  /**
   * Accounts that already have an ACR cached for this ASIN.
   * @param {string[]} accountIds
   * @param {string} asin
   * @returns {Promise<string[]>}
   */
  static async owners(accountIds, asin) {
    if (!accountIds.length) return []
    const rows = await this.findAll({ where: { accountId: accountIds, asin } })
    return rows.map((row) => row.accountId)
  }

  /**
   * @param {string} accountId
   */
  static async removeForAccount(accountId) {
    await this.destroy({ where: { accountId } })
  }
}

module.exports = AudibleAcr
