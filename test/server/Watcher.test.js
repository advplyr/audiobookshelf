const { expect } = require('chai')
const sinon = require('sinon')
const Watcher = require('../../server/Watcher')

// exercise the watcher's podcast grace periods
describe('Watcher', () => {
  // cover independent grace periods and cancellation on reacquisition
  it('releases each podcast directory independently unless it is reacquired', () => {
    const sandbox = sinon.createSandbox()
    const clock = sandbox.useFakeTimers()
    sandbox.stub(Watcher, 'ignoreDirs').value([])
    sandbox.stub(Watcher, 'removeFromIgnoreTimers').value(new Map())
    const first = '/podcasts/first'
    const second = '/podcasts/second'
    const reacquired = '/podcasts/reacquired'

    try {
      Watcher.addIgnoreDir(first)
      Watcher.addIgnoreDir(second)
      Watcher.addIgnoreDir(reacquired)
      Watcher.removeIgnoreDir(first)
      Watcher.removeIgnoreDir(reacquired)
      clock.tick(1000)
      Watcher.removeIgnoreDir(second)

      clock.tick(3999)
      Watcher.addIgnoreDir(`${reacquired}/`)
      expect(Watcher.ignoreDirs).to.have.members([first, second, reacquired])

      clock.tick(1)
      expect(Watcher.ignoreDirs).to.have.members([second, reacquired])
      clock.tick(1000)
      expect(Watcher.ignoreDirs).to.deep.equal([reacquired])

      Watcher.removeIgnoreDir(reacquired)
      clock.tick(5000)
      expect(Watcher.removeFromIgnoreTimers.size).to.equal(0)
      expect(Watcher.ignoreDirs).to.deep.equal([])
    } finally {
      sandbox.restore()
    }
  })
})
