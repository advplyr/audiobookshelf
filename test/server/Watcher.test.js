const { expect } = require('chai')
const sinon = require('sinon')
const Watcher = require('../../server/Watcher')

// verify delayed directory releases
describe('Watcher ignore directories', () => {
  let clock

  // reset singleton state
  beforeEach(() => {
    clock = sinon.useFakeTimers()
    Watcher.ignoreDirs = []
    Watcher.removeFromIgnoreTimers.clear()
  })

  // release fake timers
  afterEach(() => {
    // cancel pending releases
    for (const timer of Watcher.removeFromIgnoreTimers.values()) clearTimeout(timer)
    Watcher.removeFromIgnoreTimers.clear()
    Watcher.ignoreDirs = []
    clock.restore()
  })

  // release each directory independently
  it('keeps independent grace periods for different directories', () => {
    Watcher.addIgnoreDir('/podcasts/first')
    Watcher.addIgnoreDir('/podcasts/second')

    Watcher.removeIgnoreDir('/podcasts/first')
    clock.tick(1000)
    Watcher.removeIgnoreDir('/podcasts/second')

    clock.tick(3999)
    expect(Watcher.ignoreDirs).to.have.members(['/podcasts/first', '/podcasts/second'])

    clock.tick(1)
    expect(Watcher.ignoreDirs).to.deep.equal(['/podcasts/second'])
    expect(Watcher.removeFromIgnoreTimers.has('/podcasts/first')).to.equal(false)

    clock.tick(1000)
    expect(Watcher.ignoreDirs).to.deep.equal([])
    expect(Watcher.removeFromIgnoreTimers.size).to.equal(0)
  })

  // preserve a normalized reacquired directory
  it('cancels only the matching pending release when a directory is reacquired', () => {
    Watcher.addIgnoreDir('/podcasts/first/')
    Watcher.addIgnoreDir('/podcasts/second')
    Watcher.removeIgnoreDir('/podcasts/first')
    Watcher.removeIgnoreDir('/podcasts/second')

    clock.tick(4000)
    Watcher.addIgnoreDir('/podcasts/first/')

    expect(Watcher.removeFromIgnoreTimers.has('/podcasts/first')).to.equal(false)
    expect(Watcher.removeFromIgnoreTimers.has('/podcasts/second')).to.equal(true)

    clock.tick(1000)
    expect(Watcher.ignoreDirs).to.deep.equal(['/podcasts/first'])

    Watcher.removeIgnoreDir('/podcasts/first/')
    clock.tick(4999)
    expect(Watcher.ignoreDirs).to.deep.equal(['/podcasts/first'])

    clock.tick(1)
    expect(Watcher.ignoreDirs).to.deep.equal([])
    expect(Watcher.removeFromIgnoreTimers.size).to.equal(0)
  })
})
