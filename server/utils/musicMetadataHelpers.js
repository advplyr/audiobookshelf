const Path = require('path')
const Os = require('os')
const fs = require('../libs/fsExtra')
const ffmpegHelpers = require('./ffmpegHelpers')
const Logger = require('../Logger')
const { updateFile } = require('music-metadata')

// Seconds. Shorter chapters can be rounded to nothing in the time scale of the file.
const MIN_CHAPTER_DURATION = 0.01
// Seconds. The sum of the source durations can differ this much from the merged file.
const LAST_CHAPTER_TOLERANCE = 1

/**
 * Map the application model, not FFmpeg's native tag names, into common metadata.
 * @returns {import('music-metadata').TagPatch}
 */
function getCommonMetadata(libraryItem) {
  const media = libraryItem.media
  const patch = {
    title: media.title,
    artist: media.authorName,
    albumArtist: media.authorName,
    album: (media.title || '') + (media.subtitle ? `: ${media.subtitle}` : ''),
    genres: media.genres?.length ? [...media.genres] : undefined,
    date: media.publishedYear ? String(media.publishedYear) : undefined,
    comments: media.description ? [{ text: media.description }] : undefined,
    description: media.description ? [media.description] : undefined,
    composers: media.narrators?.length ? [...media.narrators] : undefined,
    copyright: media.publisher,
    grouping: media.series?.map((s) => s.name + (s.bookSeries.sequence ? ` #${s.bookSeries.sequence}` : '')).join('; ')
  }
  // Match the existing embed behavior: missing book fields do not erase file tags.
  Object.keys(patch).forEach((key) => {
    if (!patch[key]) delete patch[key]
  })
  return patch
}

function isMp4(mimeType) {
  return mimeType === 'audio/mp4' || mimeType === 'audio/x-m4a' || mimeType === 'audio/x-m4b' || mimeType === 'video/mp4'
}

function pictureFromBytes(data) {
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return { format: 'image/png', data }
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return { format: 'image/jpeg', data }
  return null
}

async function readCover(coverPath) {
  const picture = pictureFromBytes(await fs.readFile(coverPath))
  if (picture) return picture

  // FFmpeg remains an image converter, but it never remuxes the audio here.
  const directory = await fs.mkdtemp(Path.join(Os.tmpdir(), 'abs-cover-'))
  try {
    const convertedPath = Path.join(directory, 'cover.jpg')
    if (!(await ffmpegHelpers.resizeImage(coverPath, convertedPath, null, null))) throw new Error('Failed to convert cover image')
    const converted = pictureFromBytes(await fs.readFile(convertedPath))
    if (!converted) throw new Error('Converted cover must be JPEG or PNG')
    return converted
  } finally {
    await fs.remove(directory)
  }
}

/**
 * Chapters as the MP4 writer needs them: increasing starts within the audio, without gaps.
 * Like FFmpeg, a chapter lasts until the next one starts; an end is only passed on
 * when the last chapter stops clearly before the audio does.
 * Chapters without a duration, or which start after the end of the audio, are left out.
 * @param {Array<{title: string, start: number, end: number}>} chapters - Times are in seconds.
 * @param {number} [duration] - Duration of the audio file in seconds.
 */
function normalizeChapters(chapters, duration) {
  const audioEnd = duration > 0 ? duration : Infinity
  const sorted = [...chapters].sort((a, b) => a.start - b.start)
  const kept = sorted.filter((chapter, i) => Math.min(sorted[i + 1]?.start ?? Infinity, audioEnd) - chapter.start >= MIN_CHAPTER_DURATION)
  if (kept.length < chapters.length) {
    Logger.warn(`[musicMetadataHelpers] Skipping ${chapters.length - kept.length} of ${chapters.length} chapters without a duration or after the end of the audio`)
  }
  return kept.map((chapter, i) => {
    const entry = { title: chapter.title || '', start: Math.max(chapter.start, 0), timeScale: 1 }
    const isLast = i === kept.length - 1
    if (isLast && chapter.end > chapter.start && chapter.end < audioEnd - LAST_CHAPTER_TOLERANCE) entry.end = chapter.end
    return entry
  })
}

/**
 * Embed MP4 metadata with a QuickTime text chapter track, without re-encoding audio.
 * Null/undefined chapters mean "not selected" (multi-file books); [] explicitly removes chapters.
 * @param {string} audioPath
 * @param {string|null} coverPath
 * @param {import('music-metadata').TagPatch} commonMetadata
 * @param {Array|null|undefined} chapters - Chapter times are in seconds.
 * @param {number} track
 * @param {number} trackTotal
 * @param {number} [duration] - Duration of the audio file in seconds.
 * @param {function(number): void|null} [progressCB]
 * @param {typeof updateFile} [write] - Injection point for tests.
 */
async function addCoverAndMetadataToFile(audioPath, coverPath, commonMetadata, chapters, track, trackTotal, duration, progressCB = null, write = updateFile) {
  const patch = { ...commonMetadata }
  if (track && !isNaN(track)) {
    patch.trackNumber = track
    patch.trackTotal = trackTotal
  }
  if (chapters != null) {
    patch.chapters = normalizeChapters(chapters, duration)
  }
  if (coverPath) patch.picture = [await readCover(coverPath)]

  if (progressCB) progressCB(0)
  // MP4 is staged to disk before overwriting; retain the inode, permissions and hard links
  // used by the scanner and by shared/NAS folders, just like copyToExisting did.
  await write(audioPath, patch, { mp4ChapterFormat: 'quicktime', atomic: false })
  if (progressCB) progressCB(100)
}

module.exports = { getCommonMetadata, isMp4, normalizeChapters, addCoverAndMetadataToFile }
