/** Keep feed URLs (which can contain subscription tokens) out of episode responses. */
function normalizeEpisodeImageUrl(value) {
  if (typeof value !== 'string' || value.length > 8192) return null
  try {
    const url = new URL(value.trim())
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null
    url.hash = ''
    return url.href
  } catch {
    return null
  }
}

function getEpisodeImageUrl(libraryItemId, episode) {
  if (!libraryItemId || !episode?.id || !episode.extraData?.imageUrl) return null
  return `/api/items/${libraryItemId}/episodes/${episode.id}/cover?ts=${episode.updatedAt?.valueOf() || 0}`
}

module.exports = { normalizeEpisodeImageUrl, getEpisodeImageUrl }
