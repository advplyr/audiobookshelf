const { expect } = require('chai')

const TaskManager = require('../../../server/managers/TaskManager')
const Task = require('../../../server/objects/Task')
const { makeUser, connectUsers } = require('../socketTestUtils')

describe('TaskManager', () => {
  const admin = makeUser('admin', 'admin')
  const libraryA = makeUser('a', 'user', { accessAllLibraries: false, librariesAccessible: ['lib-a'] })
  const libraryB = makeUser('b', 'user', { accessAllLibraries: false, librariesAccessible: ['lib-b'] })
  const allLibraries = makeUser('all', 'user')
  const title = { text: 'Task', key: 'Task' }

  let sockets

  beforeEach(() => {
    sockets = connectUsers([admin, libraryA, libraryB, allLibraries])
  })

  afterEach(() => {
    TaskManager.tasks = []
    sockets.restore()
  })

  it('sends a library task only to users who can access its library', () => {
    const task = TaskManager.createAndAddTask('library-scan', title, null, true, { libraryId: 'lib-b' })
    TaskManager.taskFinished(task)

    for (const userId of ['admin', 'b', 'all']) {
      expect(sockets.received(userId, 'task_started'), userId).to.have.length(1)
      expect(sockets.received(userId, 'task_finished'), userId).to.have.length(1)
    }
    expect(sockets.received('a', 'task_started')).to.have.length(0)
    expect(sockets.received('a', 'task_finished')).to.have.length(0)
  })

  it('sends tasks whose data has server file paths only to admins', () => {
    for (const action of ['embed-metadata', 'encode-m4b']) {
      const task = new Task()
      task.setData(action, title, null, false, { libraryId: 'lib-b', libraryItemId: 'item-1', libraryItemDir: '/books/item' })
      TaskManager.addTask(task)
    }

    expect(sockets.received('admin', 'task_started')).to.have.length(2)
    for (const userId of ['a', 'b', 'all']) {
      expect(sockets.received(userId, 'task_started'), userId).to.have.length(0)
    }
  })

  it('sends tasks without a library only to admins', () => {
    TaskManager.createAndAddTask('opml-import', title, null, true, null)
    TaskManager.createAndEmitFailedTask('opml-import-feed', title, null, title)

    expect(sockets.received('admin', 'task_started')).to.have.length(2)
    expect(sockets.received('all', 'task_started')).to.have.length(0)
  })

  it('uses the task user filter in place of the library check', () => {
    TaskManager.createAndAddTask('download-podcast-episode', title, null, false, { libraryId: 'lib-b' }, (user) => user.id === 'all')

    expect(sockets.received('admin', 'task_started')).to.have.length(1)
    expect(sockets.received('all', 'task_started')).to.have.length(1)
    expect(sockets.received('b', 'task_started')).to.have.length(0)
  })

  it('does not send the user filter to clients', () => {
    TaskManager.createAndAddTask('download-podcast-episode', title, null, false, { libraryId: 'lib-b' }, () => true)

    expect(sockets.received('admin', 'task_started')[0]).to.not.have.property('userFilter')
  })

  it('getTasksForUser returns only the tasks the user may see', () => {
    TaskManager.createAndAddTask('library-scan', title, null, true, { libraryId: 'lib-a' })
    TaskManager.createAndAddTask('library-scan', title, null, true, { libraryId: 'lib-b' })

    expect(TaskManager.getTasksForUser(libraryA).map((t) => t.data.libraryId)).to.deep.equal(['lib-a'])
    expect(TaskManager.getTasksForUser(admin)).to.have.length(2)
  })
})
