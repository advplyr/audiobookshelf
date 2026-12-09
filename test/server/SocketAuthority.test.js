const { expect } = require('chai')
const sinon = require('sinon')
const SocketAuthority = require('../../server/SocketAuthority')

describe('SocketAuthority', function () {
  let originalClients

  /**
   * @param {string} id
   * @param {(li: any) => boolean} [canAccess]
   */
  function addClient(id, canAccess = () => true) {
    const client = {
      id,
      socket: { emit: sinon.stub() },
      user: { checkCanAccessLibraryItem: sinon.spy(canAccess) }
    }
    SocketAuthority.clients[id] = client
    return client
  }

  function makeLibraryItem(id) {
    return { id, toOldJSONExpanded: sinon.spy(() => ({ id, expanded: true })) }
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

    it('returns the emitted JSON so callers can reuse it', function () {
      const libraryItem = makeLibraryItem('li1')
      const c1 = addClient('s1')

      const returned = SocketAuthority.libraryItemEmitter('item_updated', libraryItem)

      expect(returned).to.equal(c1.socket.emit.firstCall.args[1])
      expect(libraryItem.toOldJSONExpanded.callCount).to.equal(1)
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
})
