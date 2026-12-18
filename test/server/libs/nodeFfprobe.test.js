const { expect } = require('chai')
const { EventEmitter } = require('events')
const childProcess = require('child_process')
const sinon = require('sinon')

const ffprobe = require('../../../server/libs/nodeFfprobe')

describe('nodeFfprobe timeout handling', () => {
  afterEach(() => {
    sinon.restore()
  })

  const makeMockProc = () => {
    const proc = new EventEmitter()
    proc.stdout = new EventEmitter()
    proc.stdout.setEncoding = sinon.spy()
    proc.stderr = new EventEmitter()
    proc.stderr.setEncoding = sinon.spy()
    proc.kill = sinon.spy()
    return proc
  }

  it('rejects and escalates SIGTERM to SIGKILL for a hung ffprobe process', async () => {
    const clock = sinon.useFakeTimers()
    const proc = makeMockProc()
    sinon.stub(childProcess, 'spawn').returns(proc)

    const promise = ffprobe('/mnt/library/book.m4b', { timeoutMs: 500 })
    let caught = null
    promise.catch((err) => {
      caught = err
    })

    await clock.tickAsync(500)
    expect(caught).to.be.an('error')
    expect(caught.message).to.include('timed out after 500ms')
    expect(proc.kill.calledWith('SIGTERM')).to.be.true

    await clock.tickAsync(2000)
    expect(proc.kill.calledWith('SIGKILL')).to.be.true
  })

  it('clears the SIGKILL fallback timer when ffprobe exits after SIGTERM', async () => {
    const clock = sinon.useFakeTimers()
    const proc = makeMockProc()
    sinon.stub(childProcess, 'spawn').returns(proc)

    const promise = ffprobe('/mnt/library/book.m4b', { timeoutMs: 500 })
    let caught = null
    promise.catch((err) => {
      caught = err
    })

    await clock.tickAsync(500)
    expect(caught).to.be.an('error')
    expect(proc.kill.calledOnceWith('SIGTERM')).to.be.true

    proc.emit('close', null, 'SIGTERM')
    await clock.tickAsync(2000)
    expect(proc.kill.calledWith('SIGKILL')).to.be.false
  })

  it('resolves parsed JSON on normal completion without killing the process', async () => {
    const proc = makeMockProc()
    sinon.stub(childProcess, 'spawn').returns(proc)

    const promise = ffprobe('/mnt/library/book.m4b', { timeoutMs: 5000 })
    proc.stdout.emit('data', '{"format":{"duration":"120.5"}}')
    proc.emit('close', 0, null)

    const result = await promise
    expect(result).to.deep.equal({ format: { duration: '120.5' } })
    expect(proc.kill.called).to.be.false
  })
})
