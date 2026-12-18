const { expect } = require('chai')
const sinon = require('sinon')

const Logger = require('../../server/Logger')
const Database = require('../../server/Database')
const Watcher = require('../../server/Watcher')
const SocketAuthority = require('../../server/SocketAuthority')
const CronManager = require('../../server/managers/CronManager')
const Server = require('../../server/Server')

describe('Graceful shutdown and database disconnect', () => {
  beforeEach(() => {
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')
  })

  afterEach(() => {
    sinon.restore()
    Database.sequelize = null
    Database._disconnectPromise = null
  })

  it('deduplicates concurrent Database.disconnect() calls and clears sequelize in finally', async () => {
    let resolveClose
    const closeSpy = sinon.spy(
      () =>
        new Promise((resolve) => {
          resolveClose = resolve
        })
    )
    Database.sequelize = { close: closeSpy }

    const p1 = Database.disconnect()
    const p2 = Database.disconnect()
    expect(closeSpy.calledOnce).to.be.true

    resolveClose()
    await Promise.all([p1, p2])

    expect(Database.sequelize).to.be.null
    expect(Database._disconnectPromise).to.be.null

    // Subsequent disconnect when already closed is a no-op
    await Database.disconnect()
    expect(closeSpy.calledOnce).to.be.true
  })

  it('stops all scheduled cron jobs in CronManager.stop()', () => {
    const openStop = sinon.spy()
    const libStop = sinon.spy()
    const podStop = sinon.spy()

    const cronManager = new CronManager(null)
    cronManager.openSessionCleanupCron = { stop: openStop }
    cronManager.libraryScanCrons = [{ libraryId: 'lib-1', task: { stop: libStop } }]
    cronManager.podcastCrons = [{ libraryItemId: 'pod-1', task: { stop: podStop } }]

    cronManager.stop()

    expect(openStop.calledOnce).to.be.true
    expect(libStop.calledOnce).to.be.true
    expect(podStop.calledOnce).to.be.true
    expect(cronManager.openSessionCleanupCron).to.be.null
    expect(cronManager.libraryScanCrons).to.deep.equal([])
    expect(cronManager.podcastCrons).to.deep.equal([])
  })

  it('still closes HTTP server and disconnects Database when Watcher or SocketAuthority fails during Server.stop()', async () => {
    const cronStop = sinon.spy()
    const closeIdleSpy = sinon.spy()
    const httpCloseSpy = sinon.spy((cb) => cb())
    const disconnectStub = sinon.stub(Database, 'disconnect').resolves()

    sinon.stub(Watcher, 'close').throws(new Error('watcher close failed'))
    sinon.stub(SocketAuthority, 'close').rejects(new Error('socket close failed'))

    const fakeServerInstance = {
      cronManager: { stop: cronStop },
      server: {
        close: httpCloseSpy,
        closeIdleConnections: closeIdleSpy,
        closeAllConnections: sinon.spy()
      }
    }

    await Server.prototype.stop.call(fakeServerInstance)

    expect(cronStop.calledOnce).to.be.true
    expect(httpCloseSpy.calledOnce).to.be.true
    expect(closeIdleSpy.calledOnce).to.be.true
    expect(disconnectStub.calledOnce).to.be.true
  })

  it('forces open HTTP connections closed after 5s timeout during Server.stop()', async () => {
    const clock = sinon.useFakeTimers()
    const closeAllSpy = sinon.spy()
    const closeIdleSpy = sinon.spy()
    const disconnectStub = sinon.stub(Database, 'disconnect').resolves()

    sinon.stub(Watcher, 'close').returns([Promise.resolve()])
    sinon.stub(SocketAuthority, 'close').resolves()

    const fakeServerInstance = {
      cronManager: { stop: sinon.spy() },
      server: {
        close: sinon.spy(), // intentionally never invokes callback
        closeIdleConnections: closeIdleSpy,
        closeAllConnections: closeAllSpy
      }
    }

    const stopPromise = Server.prototype.stop.call(fakeServerInstance)
    await clock.tickAsync(5000)
    await stopPromise

    expect(closeIdleSpy.calledOnce).to.be.true
    expect(closeAllSpy.calledOnce).to.be.true
    expect(disconnectStub.calledOnce).to.be.true
  })
})
