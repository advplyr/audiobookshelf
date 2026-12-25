const { execFile } = require('node:child_process')
const axios = require('axios').default
const { LRUCache } = require('lru-cache')
const limit = require('p-limit')(3)
const ssrfFilter = require('ssrf-req-filter')
const { normalizeEpisodeImageUrl } = require('../utils/episodeArtwork')
const Logger = require('../Logger')

const maxBytes = 8 * 1024 * 1024
const formats = new Map([
  ['image/jpeg', 'jpeg_pipe'],
  ['image/png', 'png_pipe'],
  ['image/webp', 'webp_pipe'],
  ['image/gif', 'gif_pipe']
])

// Decode one frame from memory. Never hand a remote URL or a playlist to FFmpeg.
function thumbnail(data, format) {
  return new Promise((resolve, reject) => {
    const args = ['-v', 'error', '-protocol_whitelist', 'pipe', '-f', format, '-threads', '1', '-max_pixels', '36000000', '-i', 'pipe:0', '-frames:v', '1', '-vf', 'scale=800:800:force_original_aspect_ratio=decrease', '-threads', '1', '-q:v', '3', '-f', 'mjpeg', 'pipe:1']
    const child = execFile(process.env.FFMPEG_PATH || 'ffmpeg', args, { encoding: 'buffer', timeout: 8000, maxBuffer: 2 * 1024 * 1024 }, (err, image) => {
      if (err || !image.length) return reject(new Error('Invalid episode image'))
      resolve(image)
    })
    child.stdin.on('error', reject)
    child.stdin.end(data)
  })
}

async function download(url, signal) {
  // Check every hop separately, including redirects to a different protocol.
  for (let hop = 0; url && hop <= 3; hop++) {
    const agent = ssrfFilter(url)
    const response = await axios.get(url, {
      httpAgent: agent,
      httpsAgent: agent,
      proxy: false,
      maxRedirects: 0,
      maxContentLength: maxBytes,
      responseType: 'arraybuffer',
      timeout: 8000,
      signal,
      headers: { Accept: 'image/jpeg, image/png, image/webp, image/gif', 'User-Agent': 'audiobookshelf (+https://audiobookshelf.org)' },
      validateStatus: (status) => status === 200 || [301, 302, 303, 307, 308].includes(status)
    })
    if (response.status === 200) {
      const format = formats.get(response.headers['content-type']?.split(';')[0].trim().toLowerCase())
      if (!format || !response.data.length || response.data.length > maxBytes) throw new Error('Unsupported episode image')
      return thumbnail(response.data, format)
    }
    if (!response.headers.location) break
    url = normalizeEpisodeImageUrl(new URL(response.headers.location, url).href)
  }
  throw new Error('Invalid episode image redirect')
}

// Coalesce simultaneous requests and retry unavailable artwork after a short delay.
const cache = new LRUCache({
  max: 512,
  maxSize: 32 * 1024 * 1024,
  sizeCalculation: (image) => image.length || 1,
  ttl: 6 * 60 * 60 * 1000,
  fetchMethod: async (url, stale, { options }) => {
    try {
      return await limit(() => download(url, global.AbortSignal.timeout(10000)))
    } catch (error) {
      options.ttl = 60000
      Logger.debug('[EpisodeArtwork] Using podcast cover', error.response?.status || error.code || error.name)
      return false
    }
  }
})

module.exports.get = async (value) => {
  const url = normalizeEpisodeImageUrl(value)
  return url ? cache.fetch(url) : null
}
