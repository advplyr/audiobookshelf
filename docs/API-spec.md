# Podcast episode artwork

Podcast episodes and active podcast playback sessions include a nullable
`episodeImageUrl`. When present, request this server-relative URL under the
configured base path with normal API authentication. Otherwise use the
podcast cover. The podcast's own `coverPath` is unchanged.

`GET /api/items/{id}/episodes/{episodeId}/cover` returns a JPEG for an
episode of an accessible podcast. If the source is missing, unsupported or
unavailable, the endpoint serves the show cover. It returns 400 for invalid
IDs, 401 for unauthenticated requests, 403 for denied access and 404 when
the item, episode or both images are missing. The optional `ts` query value
is for cache invalidation. Clients cannot supply a remote URL to this endpoint.

Parsed RSS items use `imageUrl` for the source image. Include it when submitting
a feed episode for download. Normal feed checks update existing downloads by
GUID or enclosure URL without downloading the audio again. Archived episodes
no longer listed in the feed retain their last known artwork.
