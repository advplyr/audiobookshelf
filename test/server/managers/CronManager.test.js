const { expect } = require('chai')
const sinon = require('sinon')

const Logger = require('../../../server/Logger')
const CronManager = require('../../../server/managers/CronManager')

describe('CronManager library scan crons', () => {
  let manager

  beforeEach(() => {
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'error')
    manager = new CronManager({}, {})
  })

  afterEach(() => {
    manager.libraryScanCrons.forEach((c) => c.task.stop())
    sinon.restore()
  })

  it('skips a library with an invalid cron expression', () => {
    const library = { id: 'lib1', name: 'Books', settings: { autoScanCronExpression: 'nope' } }

    expect(() => manager.startCronForLibrary(library)).to.not.throw()
    expect(manager.libraryScanCrons).to.have.length(0)
  })

  it('does not let one invalid library stop the others from scheduling', () => {
    const bad = { id: 'lib1', name: 'Bad', settings: { autoScanCronExpression: 'nope' } }
    const good = { id: 'lib2', name: 'Good', settings: { autoScanCronExpression: '0 0 * * *' } }

    expect(() => manager.initLibraryScanCrons([bad, good])).to.not.throw()
    expect(manager.libraryScanCrons.map((c) => c.libraryId)).to.deep.equal(['lib2'])
  })
})
