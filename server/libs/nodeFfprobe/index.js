//
// node-ffprobe modified for audiobookshelf
// SOURCE: https://github.com/ListenerApproved/node-ffprobe
//

const childProcess = require('child_process')

const DEFAULT_TIMEOUT_MS = 60000
const MAX_TIMEOUT_MS = 3600000

function resolveTimeoutMs(options) {
  if (options && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
    return Math.min(options.timeoutMs, MAX_TIMEOUT_MS)
  }
  return module.exports.DEFAULT_TIMEOUT_MS || DEFAULT_TIMEOUT_MS
}

module.exports = (function () {
  function doProbe(file, options = {}) {
    const timeoutMs = resolveTimeoutMs(options)
    return new Promise((resolve, reject) => {
      const proc = childProcess.spawn(module.exports.FFPROBE_PATH || 'ffprobe', ['-hide_banner', '-loglevel', 'fatal', '-show_error', '-show_format', '-show_streams', '-show_programs', '-show_chapters', '-show_private_data', '-print_format', 'json', file])
      const probeData = []
      const errData = []
      let settled = false
      let killTimer = null

      const clearTimers = () => {
        clearTimeout(timeoutTimer)
        clearTimeout(killTimer)
      }

      const timeoutTimer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          proc.kill('SIGTERM')
        } catch {
          // ignore
        }
        killTimer = setTimeout(() => {
          try {
            proc.kill('SIGKILL')
          } catch {
            // ignore
          }
        }, 2000)
        if (typeof killTimer.unref === 'function') killTimer.unref()
        reject(new Error(`ffprobe timed out after ${timeoutMs}ms for "${file}"`))
      }, timeoutMs)
      if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref()

      proc.stdout.setEncoding('utf8')
      proc.stderr.setEncoding('utf8')
      proc.stdout.on('data', (data) => probeData.push(data))
      proc.stderr.on('data', (data) => errData.push(data))

      proc.on('error', (err) => {
        clearTimers()
        if (settled) return
        settled = true
        reject(err)
      })
      proc.on('close', (code, signal) => {
        clearTimers()
        if (settled) return
        settled = true
        const stdoutText = probeData.join('')
        try {
          resolve(JSON.parse(stdoutText))
        } catch (err) {
          const stderrText = errData.join('').trim()
          if (!stdoutText.trim() || code !== 0 || signal) {
            reject(new Error(`ffprobe failed (code=${code}, signal=${signal})${stderrText ? `: ${stderrText}` : ''}`))
          } else {
            reject(err)
          }
        }
      })
    })
  }

  doProbe.DEFAULT_TIMEOUT_MS = DEFAULT_TIMEOUT_MS
  return doProbe
})()
