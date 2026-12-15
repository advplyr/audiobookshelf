const Path = require('path')
const Os = require('os')
const fs = require('../libs/fsExtra')
const ffmpegHelpers = require('./ffmpegHelpers')
const { updateFile } = require('music-metadata')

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
 * Embed MP4 metadata with a QuickTime text chapter track, without re-encoding audio.
 * Null/undefined chapters mean "not selected" (multi-file books); [] explicitly removes chapters.
 * Writer validation errors must propagate: falling back to Nero can silently lose chapter information.
 * @param {string} audioPath
 * @param {string|null} coverPath
 * @param {import('music-metadata').TagPatch} commonMetadata
 * @param {Array|null|undefined} chapters - Chapter times are in seconds.
 * @param {number} track
 * @param {number} trackTotal
 * @param {function(number): void|null} [progressCB]
 * @param {typeof updateFile} [write] - Injection point for tests.
 */
async function addCoverAndMetadataToFile(audioPath, coverPath, commonMetadata, chapters, track, trackTotal, progressCB = null, write = updateFile) {
  const patch = { ...commonMetadata }
  if (track && !isNaN(track)) {
    patch.trackNumber = track
    patch.trackTotal = trackTotal
  }
  if (chapters != null) {
    patch.chapters = chapters.map((chapter) => ({ title: chapter.title || '', start: chapter.start, end: chapter.end, timeScale: 1 }))
  }
  if (coverPath) patch.picture = [await readCover(coverPath)]

  if (progressCB) progressCB(0)
  // MP4 is staged to disk before overwriting; retain the inode, permissions and hard links
  // used by the scanner and by shared/NAS folders, just like copyToExisting did.
  await write(audioPath, patch, { mp4ChapterFormat: 'quicktime', atomic: false })
  if (progressCB) progressCB(100)
}

module.exports = { getCommonMetadata, isMp4, addCoverAndMetadataToFile }
