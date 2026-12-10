const { expect } = require('chai')
const sinon = require('sinon')
const http = require('http')
const SocketAuthority = require('../../server/SocketAuthority')
const Logger = require('../../server/Logger')
const { ApiVersion } = require('../../server/utils/constants')

describe('SocketAuthority', function () {
  let originalClients

  /**
   * @param {string} id
   * @param {(li: any) => boolean} [canAccess]
   * @param {number} [apiVersion]
   */
  function addClient(id, canAccess = () => true, apiVersion = ApiVersion.Legacy) {
    const client = {
      id,
      apiVersion,
      socket: { emit: sinon.stub() },
      user: { checkCanAccessLibraryItem: sinon.spy(canAccess) }
    }
    SocketAuthority.clients[id] = client
    return client
  }

  function makeLibraryItem(id) {
    return {
      id,
      libraryId: 'lib1',
      toOldJSONExpanded: sinon.spy(() => ({ id, expanded: true })),
      toOldJSONMinified: sinon.spy(() => ({ id, minified: true }))
    }
  }

  beforeEach(function () {
    originalClients = SocketAuthority.clients
    SocketAuthority.clients = {}
  })

  afterEach(function () {
    SocketAuthority.clients = originalClients
    sinon.restore()
  })

  describe('libraryItemEmitter', function () {
    it('serializes the item once and emits the same JSON to every client with access', function () {
      const libraryItem = makeLibraryItem('li1')
      const c1 = addClient('s1')
      const c2 = addClient('s2')
      const c3 = addClient('s3')

      SocketAuthority.libraryItemEmitter('item_updated', libraryItem)

      expect(libraryItem.toOldJSONExpanded.callCount).to.equal(1)
      const json = libraryItem.toOldJSONExpanded.firstCall.returnValue
      for (const c of [c1, c2, c3]) {
        expect(c.socket.emit.calledOnceWithExactly('item_updated', json)).to.be.true
      }
    })

    it('sends the expanded item to v3 clients by default', function () {
      const libraryItem = makeLibraryItem('li1')
      const v3 = addClient('s1', undefined, ApiVersion.V3)

      SocketAuthority.libraryItemEmitter('item_updated', libraryItem)

      expect(v3.socket.emit.calledOnceWithExactly('item_updated', libraryItem.toOldJSONExpanded.firstCall.returnValue)).to.be.true
      expect(libraryItem.toOldJSONMinified.called).to.be.false
    })

    it("sends v3 clients the minified item and legacy clients the expanded item with v3: 'minified'", function () {
      const libraryItem = makeLibraryItem('li1')
      const legacy = addClient('s1', undefined, ApiVersion.Legacy)
      const v3 = addClient('s2', undefined, ApiVersion.V3)
      const denied = addClient('s3', () => false, ApiVersion.V3)

      SocketAuthority.libraryItemEmitter('item_updated', libraryItem, { v3: 'minified' })

      expect(legacy.socket.emit.calledOnceWithExactly('item_updated', libraryItem.toOldJSONExpanded.firstCall.returnValue)).to.be.true
      expect(v3.socket.emit.calledOnceWithExactly('item_updated', libraryItem.toOldJSONMinified.firstCall.returnValue)).to.be.true
      expect(denied.socket.emit.called).to.be.false
    })

    it("sends only legacy clients the expanded item with v3: 'none'", function () {
      const libraryItem = makeLibraryItem('li1')
      const legacy = addClient('s1', undefined, ApiVersion.Legacy)
      const v3 = addClient('s2', undefined, ApiVersion.V3)

      SocketAuthority.libraryItemEmitter('item_updated', libraryItem, { v3: 'none' })

      expect(legacy.socket.emit.calledOnceWithExactly('item_updated', libraryItem.toOldJSONExpanded.firstCall.returnValue)).to.be.true
      expect(v3.socket.emit.called).to.be.false
      expect(libraryItem.toOldJSONMinified.called).to.be.false
    })

    it('keeps the per-client access check', function () {
      const libraryItem = makeLibraryItem('li1')
      const allowed = addClient('s1', () => true)
      const denied = addClient('s2', () => false)
      const unauthenticated = { id: 's3', socket: { emit: sinon.stub() } }
      SocketAuthority.clients.s3 = unauthenticated

      SocketAuthority.libraryItemEmitter('item_updated', libraryItem)

      expect(allowed.socket.emit.calledOnce).to.be.true
      expect(denied.socket.emit.called).to.be.false
      expect(unauthenticated.socket.emit.called).to.be.false
      expect(denied.user.checkCanAccessLibraryItem.calledOnceWithExactly(libraryItem)).to.be.true
    })
  })

  describe('versionedEmitter', function () {
    it('sends each client the payload for its api version', function () {
      const legacy = addClient('s1', undefined, ApiVersion.Legacy)
      const v3 = addClient('s2', undefined, ApiVersion.V3)
      const legacyData = { shape: 'legacy' }
      const v3Data = { shape: 'v3' }

      SocketAuthority.versionedEmitter('evt', { [ApiVersion.Legacy]: legacyData, [ApiVersion.V3]: v3Data })

      expect(legacy.socket.emit.calledOnceWithExactly('evt', legacyData)).to.be.true
      expect(v3.socket.emit.calledOnceWithExactly('evt', v3Data)).to.be.true
    })

    it('applies the user filter and skips unauthenticated clients', function () {
      const allowed = addClient('s1', undefined, ApiVersion.V3)
      const denied = addClient('s2', undefined, ApiVersion.V3)
      const unauthenticated = { id: 's3', apiVersion: ApiVersion.V3, socket: { emit: sinon.stub() } }
      SocketAuthority.clients.s3 = unauthenticated

      SocketAuthority.versionedEmitter('evt', { [ApiVersion.Legacy]: {}, [ApiVersion.V3]: {} }, (user) => user === allowed.user)

      expect(allowed.socket.emit.calledOnce).to.be.true
      expect(denied.socket.emit.called).to.be.false
      expect(unauthenticated.socket.emit.called).to.be.false
    })

    it('does not send to clients whose api version payload is null', function () {
      const loggerErrorStub = sinon.stub(Logger, 'error')
      const legacy = addClient('s1', undefined, ApiVersion.Legacy)
      const v3 = addClient('s2', undefined, ApiVersion.V3)
      const v3Data = { shape: 'v3' }

      SocketAuthority.versionedEmitter('evt', { [ApiVersion.Legacy]: null, [ApiVersion.V3]: v3Data })

      expect(legacy.socket.emit.called).to.be.false
      expect(v3.socket.emit.calledOnceWithExactly('evt', v3Data)).to.be.true
      expect(loggerErrorStub.called).to.be.false
    })

    it('logs an error and skips clients whose api version has no payload', function () {
      const loggerErrorStub = sinon.stub(Logger, 'error')
      const legacy = addClient('s1', undefined, ApiVersion.Legacy)
      const v3 = addClient('s2', undefined, ApiVersion.V3)

      SocketAuthority.versionedEmitter('evt', { [ApiVersion.Legacy]: { shape: 'legacy' } })

      expect(legacy.socket.emit.calledOnce).to.be.true
      expect(v3.socket.emit.called).to.be.false
      expect(loggerErrorStub.calledOnce).to.be.true
    })
  })

  describe('podcastEpisodesRemovedEmitter', function () {
    it('sends episodes_removed only to v3 clients that can access the item', function () {
      const libraryItem = makeLibraryItem('li1')
      const legacy = addClient('s1', undefined, ApiVersion.Legacy)
      const v3 = addClient('s2', undefined, ApiVersion.V3)
      const denied = addClient('s3', () => false, ApiVersion.V3)
      const episodes = [
        { id: 'ep1', audioFile: { ino: '101' } },
        { id: 'ep2', audioFile: null }
      ]

      SocketAuthority.podcastEpisodesRemovedEmitter(libraryItem, episodes)

      expect(legacy.socket.emit.called).to.be.false
      expect(denied.socket.emit.called).to.be.false
      expect(v3.socket.emit.calledOnce).to.be.true
      expect(v3.socket.emit.firstCall.args).to.deep.equal([
        'episodes_removed',
        {
          libraryItemId: 'li1',
          libraryId: 'lib1',
          episodes: [
            { id: 'ep1', libraryFileIno: '101' },
            { id: 'ep2', libraryFileIno: null }
          ]
        }
      ])
    })
  })

  describe('podcastEpisodesUpdatedEmitter', function () {
    it('sends episodes_updated only to v3 clients that can access the item', function () {
      const libraryItem = makeLibraryItem('li1')
      const legacy = addClient('s1', undefined, ApiVersion.Legacy)
      const v3 = addClient('s2', undefined, ApiVersion.V3)
      const denied = addClient('s3', () => false, ApiVersion.V3)
      const episodes = [
        { id: 'ep1', toOldJSONExpanded: sinon.spy((libraryItemId) => ({ id: 'ep1', libraryItemId })) },
        { id: 'ep2', toOldJSONExpanded: sinon.spy((libraryItemId) => ({ id: 'ep2', libraryItemId })) }
      ]

      SocketAuthority.podcastEpisodesUpdatedEmitter(libraryItem, episodes)

      expect(denied.socket.emit.called).to.be.false
      expect(legacy.socket.emit.called).to.be.false
      expect(v3.socket.emit.calledOnce).to.be.true
      expect(v3.socket.emit.firstCall.args).to.deep.equal([
        'episodes_updated',
        {
          libraryItemId: 'li1',
          libraryId: 'lib1',
          episodes: [
            { id: 'ep1', libraryItemId: 'li1' },
            { id: 'ep2', libraryItemId: 'li1' }
          ]
        }
      ])
      expect(libraryItem.toOldJSONExpanded.called).to.be.false
    })
  })

  describe('libraryItemsEmitter', function () {
    it('serializes each item once and reuses the JSON across clients', function () {
      const li1 = makeLibraryItem('li1')
      const li2 = makeLibraryItem('li2')
      const c1 = addClient('s1')
      const c2 = addClient('s2')

      SocketAuthority.libraryItemsEmitter('items_updated', [li1, li2])

      expect(li1.toOldJSONExpanded.callCount).to.equal(1)
      expect(li2.toOldJSONExpanded.callCount).to.equal(1)
      const expected = [li1.toOldJSONExpanded.firstCall.returnValue, li2.toOldJSONExpanded.firstCall.returnValue]
      expect(c1.socket.emit.calledOnce).to.be.true
      expect(c1.socket.emit.firstCall.args[0]).to.equal('items_updated')
      expect(c1.socket.emit.firstCall.args[1]).to.deep.equal(expected)
      expect(c1.socket.emit.firstCall.args[1][0]).to.equal(expected[0])
      expect(c2.socket.emit.firstCall.args[1][1]).to.equal(expected[1])
    })

    it('sends each client only the items it can access and skips clients with none', function () {
      const li1 = makeLibraryItem('li1')
      const li2 = makeLibraryItem('li2')
      const onlyLi2 = addClient('s1', (li) => li.id === 'li2')
      const none = addClient('s2', () => false)

      SocketAuthority.libraryItemsEmitter('items_updated', [li1, li2])

      expect(onlyLi2.socket.emit.calledOnce).to.be.true
      expect(onlyLi2.socket.emit.firstCall.args[1]).to.deep.equal([{ id: 'li2', expanded: true }])
      expect(none.socket.emit.called).to.be.false
    })
  })

  describe('initialize', function () {
    let originalRouterBasePath
    let originalSocketIoServers
    let httpServer

    beforeEach(function () {
      originalRouterBasePath = global.RouterBasePath
      originalSocketIoServers = SocketAuthority.socketIoServers
      SocketAuthority.socketIoServers = []
      sinon.stub(Logger, 'info')
      sinon.stub(Logger, 'debug')
    })

    afterEach(async function () {
      await SocketAuthority.close()
      if (httpServer?.listening) await new Promise((resolve) => httpServer.close(resolve))
      httpServer = null
      SocketAuthority.socketIoServers = originalSocketIoServers
      global.RouterBasePath = originalRouterBasePath
    })

    async function startServer(routerBasePath) {
      global.RouterBasePath = routerBasePath
      httpServer = http.createServer()
      SocketAuthority.initialize({ server: httpServer })
      await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
      return `http://127.0.0.1:${httpServer.address().port}`
    }

    /**
     * Opens a socket.io connection with the engine.io polling transport and returns the connected client record
     *
     * @param {string} baseUrl
     * @param {string} path socket.io path
     */
    async function connect(baseUrl, path) {
      const handshake = await fetch(`${baseUrl}${path}/?EIO=4&transport=polling`).then((r) => r.text())
      const { sid } = JSON.parse(handshake.slice(1)) // engine.io "open" packet: 0{...}
      await fetch(`${baseUrl}${path}/?EIO=4&transport=polling&sid=${sid}`, { method: 'POST', body: '40' }) // socket.io CONNECT to "/"
      await fetch(`${baseUrl}${path}/?EIO=4&transport=polling&sid=${sid}`) // receive CONNECT ack
      return Object.values(SocketAuthority.clients).find((c) => c.socket.conn.id === sid)
    }

    it('opens legacy and v3 socket.io servers without a router base path', async function () {
      await startServer('')

      expect(SocketAuthority.socketIoServers.map((io) => [io.path, io.apiVersion])).to.deep.equal([
        ['/socket.io', ApiVersion.Legacy],
        ['/v3/socket.io', ApiVersion.V3]
      ])
    })

    it('also opens legacy and v3 socket.io servers under the router base path when set', async function () {
      await startServer('/abs')

      expect(SocketAuthority.socketIoServers.map((io) => [io.path, io.apiVersion])).to.deep.equal([
        ['/socket.io', ApiVersion.Legacy],
        ['/v3/socket.io', ApiVersion.V3],
        ['/abs/socket.io', ApiVersion.Legacy],
        ['/abs/v3/socket.io', ApiVersion.V3]
      ])
    })

    it('records the api version of the socket.io server each client connected to', async function () {
      const baseUrl = await startServer('/abs')

      const legacyClient = await connect(baseUrl, '/socket.io')
      const v3Client = await connect(baseUrl, '/v3/socket.io')
      const basePathLegacyClient = await connect(baseUrl, '/abs/socket.io')
      const basePathV3Client = await connect(baseUrl, '/abs/v3/socket.io')

      expect(legacyClient.apiVersion).to.equal(ApiVersion.Legacy)
      expect(v3Client.apiVersion).to.equal(ApiVersion.V3)
      expect(basePathLegacyClient.apiVersion).to.equal(ApiVersion.Legacy)
      expect(basePathV3Client.apiVersion).to.equal(ApiVersion.V3)
    })
  })
})
