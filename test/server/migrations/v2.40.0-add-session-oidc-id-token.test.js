const chai = require('chai')
const sinon = require('sinon')
const { expect } = chai

const { DataTypes } = require('sequelize')

const { up, down } = require('../../../server/migrations/v2.40.0-add-session-oidc-id-token')

describe('Migration v2.40.0-add-session-oidc-id-token', () => {
  let queryInterface, logger

  beforeEach(() => {
    queryInterface = {
      addColumn: sinon.stub().resolves(),
      removeColumn: sinon.stub().resolves(),
      tableExists: sinon.stub().resolves(true),
      describeTable: sinon.stub().resolves({}),
      sequelize: {
        Sequelize: {
          DataTypes: {
            TEXT: DataTypes.TEXT
          }
        }
      }
    }

    logger = {
      info: sinon.stub(),
      error: sinon.stub()
    }
  })

  describe('up', () => {
    it('adds a nullable TEXT oidcIdToken column to sessions table', async () => {
      await up({ context: { queryInterface, logger } })

      expect(queryInterface.addColumn.calledOnce).to.be.true
      expect(
        queryInterface.addColumn.calledWith('sessions', 'oidcIdToken', {
          type: DataTypes.TEXT,
          allowNull: true
        })
      ).to.be.true
    })

    it('is idempotent when oidcIdToken already exists', async () => {
      queryInterface.describeTable.resolves({ oidcIdToken: { type: 'TEXT', allowNull: true } })

      await up({ context: { queryInterface, logger } })

      expect(queryInterface.addColumn.called).to.be.false
    })
  })

  describe('down', () => {
    it('removes the oidcIdToken column from sessions table', async () => {
      queryInterface.describeTable.resolves({ oidcIdToken: { type: 'TEXT', allowNull: true } })

      await down({ context: { queryInterface, logger } })

      expect(queryInterface.removeColumn.calledOnceWith('sessions', 'oidcIdToken')).to.be.true
    })

    it('is idempotent when oidcIdToken does not exist', async () => {
      await down({ context: { queryInterface, logger } })

      expect(queryInterface.removeColumn.called).to.be.false
    })
  })
})
