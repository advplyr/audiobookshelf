const { expect } = require('chai')

const SocketAuthority = require('../../server/SocketAuthority')
const { makeUser, connectUsers } = require('./socketTestUtils')

describe('SocketAuthority', () => {
  let sockets

  afterEach(() => {
    sockets?.restore()
    sockets = null
  })

  describe('libraryEmitter', () => {
    it('sends only to users who can access the library', () => {
      const admin = makeUser('admin', 'admin')
      const allLibraries = makeUser('all', 'user')
      const libraryA = makeUser('a', 'user', { accessAllLibraries: false, librariesAccessible: ['lib-a'] })
      const libraryB = makeUser('b', 'user', { accessAllLibraries: false, librariesAccessible: ['lib-b'] })
      sockets = connectUsers([admin, allLibraries, libraryA, libraryB])

      SocketAuthority.libraryEmitter('author_updated', { id: 'author-1', libraryId: 'lib-b' }, 'lib-b')

      expect(sockets.received('admin', 'author_updated')).to.have.length(1)
      expect(sockets.received('all', 'author_updated')).to.have.length(1)
      expect(sockets.received('b', 'author_updated')).to.deep.equal([{ id: 'author-1', libraryId: 'lib-b' }])
      expect(sockets.received('a', 'author_updated')).to.have.length(0)
    })
  })
})
