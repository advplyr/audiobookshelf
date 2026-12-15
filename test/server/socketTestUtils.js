const User = require('../../server/models/User')
const SocketAuthority = require('../../server/SocketAuthority')

/**
 * Build a user that runs the real User access checks without a database
 *
 * @param {string} id
 * @param {string} type
 * @param {Object} [permissions]
 * @returns {import('../../server/models/User')}
 */
function makeUser(id, type, permissions = {}) {
  const fields = {
    id,
    type,
    isActive: true,
    permissions: {
      accessAllLibraries: true,
      accessAllTags: true,
      accessExplicitContent: true,
      librariesAccessible: [],
      itemTagsSelected: [],
      ...permissions
    }
  }
  // Own properties, so Sequelize attribute accessors are bypassed when another test has initialized the User model
  const user = Object.create(User.prototype)
  for (const [key, value] of Object.entries(fields)) {
    Object.defineProperty(user, key, { value, enumerable: true })
  }
  return user
}

/**
 * Replace SocketAuthority clients with one fake socket per user, recording emitted events
 *
 * @param {import('../../server/models/User')[]} users
 * @returns {{ received: (userId: string, evt: string) => any[], restore: () => void }}
 */
function connectUsers(users) {
  const originalClients = SocketAuthority.clients
  const events = []
  SocketAuthority.clients = {}
  users.forEach((user) => {
    const socketId = `socket-${user.id}`
    SocketAuthority.clients[socketId] = {
      id: socketId,
      user,
      socket: {
        emit: (evt, data) => events.push({ userId: user.id, evt, data })
      }
    }
  })
  return {
    received: (userId, evt) => events.filter((e) => e.userId === userId && e.evt === evt).map((e) => e.data),
    restore: () => {
      SocketAuthority.clients = originalClients
    }
  }
}

module.exports = { makeUser, connectUsers }
