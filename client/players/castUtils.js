function getMediaInfoFromTrack(libraryItem, display, castImage, track, chapterTitle) {
  let metadata = null
  if (libraryItem.mediaType === 'podcast') {
    metadata = new chrome.cast.media.MusicTrackMediaMetadata()
    metadata.albumArtist = display.author
    metadata.artist = display.author
    metadata.title = display.title
    metadata.albumName = libraryItem.media.metadata.title
    metadata.images = [castImage]
    metadata.releaseDate = display.episode?.publishedAt ? new Date(display.episode.publishedAt).toISOString().slice(0, 10) : undefined
    metadata.trackNumber = toPositiveInt(display.episode?.episode)
    metadata.discNumber = toPositiveInt(display.episode?.season)
  } else {
    // https://developers.google.com/cast/docs/reference/web_sender/chrome.cast.media.AudiobookChapterMediaMetadata
    metadata = new chrome.cast.media.AudiobookChapterMediaMetadata()
    metadata.bookTitle = libraryItem.media.metadata.title
    metadata.chapterNumber = track.index
    metadata.chapterTitle = chapterTitle
    metadata.images = [castImage]
    metadata.title = chapterTitle
    // A single-file book has the book title as title; show the author below it, not the title twice
    metadata.subtitle = chapterTitle === metadata.bookTitle ? display.author : metadata.bookTitle
    // Not an AudiobookChapterMediaMetadata field, but status displays read it
    metadata.artist = display.author
  }

  var trackurl = track.fullContentUrl
  var mimeType = track.mimeType
  var mediainfo = new chrome.cast.media.MediaInfo(trackurl, mimeType)
  mediainfo.metadata = metadata
  mediainfo.itemId = track.index
  mediainfo.duration = track.duration
  return mediainfo
}

// Episode and season numbers are free text from the RSS feed
function toPositiveInt(value) {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : undefined
}

// publishedDate and publishedYear are free text; send only ISO 8601 dates
function toIsoDate(value) {
  return /^\d{4}(-\d{2}){0,2}$/.test(value) ? value : undefined
}

// Same rule as FeedEpisode.checkUseChapterTitlesForEpisodes: chapter titles
// only when every track starts within 1 s of its chapter.
function getTrackTitles(libraryItem, tracks) {
  const chapters = libraryItem.media.chapters || []
  const chaptersMatchTracks = chapters.length === tracks.length && tracks.every((t, i) => Math.abs(chapters[i].start - t.startOffset) < 1)
  if (chaptersMatchTracks) return chapters.map((ch) => ch.title)
  if (tracks.length === 1) return [libraryItem.media.metadata.title]
  return tracks.map((t) => t.title)
}

// The receiver shows the current section's metadata in place of the item's, so each section carries what is shown
function buildChapterSections(chapters, tracks, bookTitle, author, castImage) {
  return chapters.map((ch, i) => {
    const track = tracks.find((t) => t.startOffset <= ch.start && ch.start < t.startOffset + t.duration)
    const section = new chrome.cast.media.AudiobookChapterMediaMetadata()
    section.chapterNumber = i + 1
    section.chapterTitle = ch.title
    section.title = ch.title
    section.subtitle = bookTitle
    section.artist = author
    section.images = [castImage]
    section.sectionStartTimeInContainer = ch.start
    section.sectionDuration = ch.end - ch.start
    if (track) section.sectionStartTimeInMedia = ch.start - track.startOffset
    return section
  })
}

// A Cast channel message holds at most 64 KiB; leave 4 KiB for the rest of the LOAD message
const MAX_QUEUE_DATA_BYTES = 60 * 1024

function buildCastQueueRequest(libraryItem, display, coverUrl, tracks, startTime) {
  const castImage = new chrome.cast.Image(coverUrl)
  const trackTitles = libraryItem.mediaType === 'podcast' ? [] : getTrackTitles(libraryItem, tracks)
  var mediaInfoItems = tracks.map((t, i) => getMediaInfoFromTrack(libraryItem, display, castImage, t, trackTitles[i]))

  let containerMetadata = null
  let chapters = []
  let queueType = chrome.cast.media.QueueType.AUDIOBOOK
  if (libraryItem.mediaType === 'podcast') {
    queueType = chrome.cast.media.QueueType.PODCAST_SERIES
    containerMetadata = new chrome.cast.media.ContainerMetadata(chrome.cast.media.ContainerType.GENERIC_CONTAINER)
    chapters = display.episode?.chapters || []
  } else {
    containerMetadata = new chrome.cast.media.AudiobookContainerMetadata()
    containerMetadata.authors = libraryItem.media.metadata.authors?.map((a) => a.name)
    containerMetadata.narrators = libraryItem.media.metadata.narrators || []
    containerMetadata.publisher = libraryItem.media.metadata.publisher || undefined
    containerMetadata.releaseDate = toIsoDate(libraryItem.media.metadata.publishedDate) || toIsoDate(libraryItem.media.metadata.publishedYear)
    chapters = libraryItem.media.chapters || []
  }
  containerMetadata.title = libraryItem.media.metadata.title
  containerMetadata.containerDuration = tracks.reduce((sum, t) => sum + t.duration, 0)
  containerMetadata.containerImages = [castImage]
  containerMetadata.sections = buildChapterSections(chapters, tracks, libraryItem.media.metadata.title, display.author, castImage)

  var mediaQueueItems = mediaInfoItems.map((mi) => {
    var queueItem = new chrome.cast.media.QueueItem(mi)
    return queueItem
  })

  // Find track to start playback and calculate track start offset
  var track = tracks.find((at) => at.startOffset <= startTime && at.startOffset + at.duration > startTime)
  var trackStartIndex = track ? track.index - 1 : 0
  var trackStartTime = Math.floor(track ? startTime - track.startOffset : 0)

  var queueData = new chrome.cast.media.QueueData(libraryItem.id, libraryItem.media.metadata.title, '', false, mediaQueueItems, trackStartIndex, trackStartTime)
  queueData.containerMetadata = containerMetadata
  queueData.queueType = queueType
  if (containerMetadata.sections?.length && new TextEncoder().encode(JSON.stringify(queueData)).length > MAX_QUEUE_DATA_BYTES) {
    containerMetadata.sections = undefined
  }
  return queueData
}

function castLoadMedia(castSession, request) {
  return new Promise((resolve) => {
    castSession.loadMedia(request).then(
      () => resolve(true),
      (reason) => {
        console.error('Load media failed', reason)
        resolve(false)
      }
    )
  })
}

function buildCastLoadRequest(libraryItem, display, coverUrl, tracks, startTime, autoplay, playbackRate) {
  var request = new chrome.cast.media.LoadRequest()

  request.queueData = buildCastQueueRequest(libraryItem, display, coverUrl, tracks, startTime)
  request.currentTime = request.queueData.startTime

  request.autoplay = autoplay
  request.playbackRate = playbackRate
  return request
}

export { buildCastLoadRequest, castLoadMedia }
