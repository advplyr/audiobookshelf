const { expect } = require('chai')
const sinon = require('sinon')
const os = require('os')
const Path = require('path')
const fs = require('../../../server/libs/fsExtra')
const LogManager = require('../../../server/managers/LogManager')
const { LogLevel } = require('../../../server/utils/constants')

describe('LogManager', function () {
  let clock
  let tmpDir
  let originalMetadataPath
  let originalServerSettings

  beforeEach(async function () {
    originalMetadataPath = global.MetadataPath
    originalServerSettings = global.ServerSettings

    tmpDir = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-logmanager-test-'))
    global.MetadataPath = tmpDir

    // Only fake Date so real filesystem operations keep working
    clock = sinon.useFakeTimers({ now: new Date(2025, 0, 1, 12), toFake: ['Date'] })

    // Keep the Logger output from the manager's own messages out of the test output
    ;['trace', 'debug', 'info', 'warn', 'error', 'log'].forEach((method) => sinon.stub(console, method))
  })

  afterEach(async function () {
    sinon.restore() // restores console and the fake clock
    global.MetadataPath = originalMetadataPath
    global.ServerSettings = originalServerSettings
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  async function logOnDay(manager, day) {
    clock.setSystemTime(new Date(2025, 0, day, 12))
    await manager.logToFile({
      timestamp: new Date().toISOString(),
      source: 'LogManager.test',
      message: `Entry for day ${day}`,
      levelName: 'INFO',
      level: LogLevel.INFO
    })
  }

  describe('daily log rollover', function () {
    it('keeps only the newest daily log files without needing a restart', async function () {
      global.ServerSettings = { loggerDailyLogsToKeep: 2 }
      const manager = new LogManager()
      await manager.init()

      for (let day = 1; day <= 4; day++) {
        await logOnDay(manager, day)
      }

      const files = (await fs.readdir(manager.DailyLogPath)).sort()
      expect(files).to.deep.equal(['2025-01-03.txt', '2025-01-04.txt'])
      expect(manager.dailyLogFiles).to.deep.equal(['2025-01-03.txt', '2025-01-04.txt'])
    })

    it('keeps only the current day when the limit is one', async function () {
      global.ServerSettings = { loggerDailyLogsToKeep: 1 }
      const manager = new LogManager()
      await manager.init()

      for (let day = 1; day <= 3; day++) {
        await logOnDay(manager, day)
      }

      const files = (await fs.readdir(manager.DailyLogPath)).sort()
      expect(files).to.deep.equal(['2025-01-03.txt'])
    })
  })
})
