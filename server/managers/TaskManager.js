const SocketAuthority = require('../SocketAuthority')
const Task = require('../objects/Task')

/**
 * @typedef TaskString
 * @property {string} text
 * @property {string} key
 * @property {string[]} [subs]
 */

// Data for these tasks includes server file paths
const ADMIN_ONLY_TASK_ACTIONS = ['embed-metadata', 'encode-m4b']

class TaskManager {
  constructor() {
    /** @type {Task[]} */
    this.tasks = []
  }

  /**
   * Check if a user may see a task.
   * Admins see every task. Other users see a task only if it passes the task's userFilter,
   * or, without one, if they can access the task's library. Tasks with no library are admin only.
   *
   * @param {import('../models/User')} user
   * @param {Task} task
   * @returns {boolean}
   */
  userCanSeeTask(user, task) {
    if (user.isAdminOrUp) return true
    if (ADMIN_ONLY_TASK_ACTIONS.includes(task.action)) return false
    if (task.userFilter) return task.userFilter(user)
    if (!task.data?.libraryId) return false
    return user.checkCanAccessLibrary(task.data.libraryId)
  }

  /**
   * Get the tasks a user may see
   *
   * @param {import('../models/User')} user
   * @returns {Task[]}
   */
  getTasksForUser(user) {
    return this.tasks.filter((task) => this.userCanSeeTask(user, task))
  }

  /**
   * Emit task event to users who can see the task
   *
   * @param {string} evt
   * @param {Task} task
   */
  emitTaskEvent(evt, task) {
    SocketAuthority.emitter(evt, task.toJSON(), (user) => this.userCanSeeTask(user, task))
  }

  /**
   * Add task and emit socket task_started event
   *
   * @param {Task} task
   */
  addTask(task) {
    this.tasks.push(task)
    this.emitTaskEvent('task_started', task)
  }

  /**
   * Remove task and emit task_finished event
   *
   * @param {Task} task
   */
  taskFinished(task) {
    if (this.tasks.some((t) => t.id === task.id)) {
      this.tasks = this.tasks.filter((t) => t.id !== task.id)
      this.emitTaskEvent('task_finished', task)
    }
  }

  /**
   * Create new task and add
   *
   * @param {string} action
   * @param {TaskString} titleString
   * @param {TaskString|null} descriptionString
   * @param {boolean} showSuccess
   * @param {Object} [data]
   * @param {(user: import('../models/User')) => boolean} [userFilter] - non-admin users who may see the task (default: users with access to data.libraryId)
   */
  createAndAddTask(action, titleString, descriptionString, showSuccess, data = {}, userFilter = null) {
    const task = new Task()
    task.setData(action, titleString, descriptionString, showSuccess, data)
    task.userFilter = userFilter
    this.addTask(task)
    return task
  }

  /**
   * Create new failed task and add
   *
   * @param {string} action
   * @param {TaskString} titleString
   * @param {TaskString|null} descriptionString
   * @param {TaskString} errorMessageString
   */
  createAndEmitFailedTask(action, titleString, descriptionString, errorMessageString) {
    const task = new Task()
    task.setData(action, titleString, descriptionString, false)
    task.setFailed(errorMessageString)
    this.emitTaskEvent('task_started', task)
    return task
  }
}
module.exports = new TaskManager()
