<template>
  <div id="lazy-feed-episodes-table" class="w-full py-6">
    <div class="flex flex-wrap flex-col md:flex-row md:items-center mb-4">
      <div class="flex items-center flex-nowrap whitespace-nowrap mb-2 md:mb-0">
        <p class="text-lg mb-0 font-semibold">{{ $strings.HeaderAllEpisodes }}</p>
        <div class="inline-flex bg-white/5 px-1 mx-2 rounded-md text-sm text-gray-100">
          <p>{{ episodes.length }} / {{ total }}</p>
        </div>
      </div>
    </div>

    <div v-if="loading" class="w-full flex justify-center py-12">
      <ui-loading-indicator />
    </div>
    <div v-else-if="!episodes.length" id="no-cached-episodes" class="h-44 flex items-center justify-center">
      <p class="text-lg">{{ $strings.MessageNoCachedEpisodes }}</p>
    </div>
    <template v-else>
      <div v-for="episode in episodes" :key="episode.id" class="flex items-center border-b border-white/10 px-2 py-3">
        <div class="grow min-w-0">
          <div class="flex items-center">
            <p class="text-sm font-semibold truncate">{{ episode.title || episode.guid }}</p>
            <widgets-podcast-type-indicator :type="episode.episodeType" />
          </div>
          <p v-if="episode.subtitle" dir="auto" class="text-sm text-gray-300 line-clamp-2 mt-1">{{ episode.subtitle }}</p>
          <div class="flex flex-wrap items-center gap-x-4 gap-y-1 mt-1 text-sm text-gray-300">
            <p v-if="episode.season">{{ $getString('LabelSeasonNumber', [episode.season]) }}</p>
            <p v-if="episode.episode">{{ $getString('LabelEpisodeNumber', [episode.episode]) }}</p>
            <p v-if="episode.publishedAt">{{ $getString('LabelPublishedDate', [$formatDate(episode.publishedAt, dateFormat)]) }}</p>
            <p v-if="episode.duration">{{ $strings.LabelDuration }}: {{ $elapsedPretty(episode.duration) }}</p>
            <p v-if="episode.enclosureSize">{{ $strings.LabelSize }}: {{ $bytesPretty(episode.enclosureSize) }}</p>
          </div>
        </div>
        <div class="flex items-center justify-end shrink-0 w-52 pl-4">
          <p v-if="episode.downloaded" class="flex items-center text-success text-sm">
            <span class="material-symbols text-xl mr-1" aria-hidden="true">download_done</span>
            {{ $strings.LabelDownloaded }}
          </p>
          <p v-else-if="queuedEpisodeIds[episode.id]" class="flex items-center text-warning text-sm">
            <span class="material-symbols text-xl mr-1" aria-hidden="true">schedule</span>
            {{ $strings.LabelQueued }}
          </p>
          <template v-else-if="userIsAdminOrUp">
            <p class="text-xs text-gray-400 mr-3 text-right">{{ $strings.LabelNotDownloaded }}</p>
            <ui-btn small :loading="!!downloadingEpisodeIds[episode.id]" @click="downloadEpisode(episode)">{{ $strings.ButtonDownloadEpisode }}</ui-btn>
          </template>
          <p v-else class="text-xs text-gray-400">{{ $strings.LabelNotDownloaded }}</p>
        </div>
      </div>
      <div v-if="hasMore" class="flex justify-center pt-4">
        <ui-btn small :loading="loadingMore" @click="loadMore">{{ $strings.ButtonLoadMoreEpisodes }}</ui-btn>
      </div>
    </template>
  </div>
</template>

<script>
export default {
  props: {
    libraryItem: {
      type: Object,
      default: () => {}
    }
  },
  data() {
    return {
      episodes: [],
      total: 0,
      page: 0,
      limit: 50,
      loading: false,
      loadingMore: false,
      queuedEpisodeIds: {},
      downloadingEpisodeIds: {}
    }
  },
  watch: {
    libraryItem: {
      handler(newVal, oldVal) {
        // Refetch the loaded pages so downloaded flags track episode downloads and removals
        if (newVal?.id && newVal.id === oldVal?.id) this.refreshLoadedPages()
      }
    }
  },
  computed: {
    libraryItemId() {
      return this.libraryItem?.id || null
    },
    dateFormat() {
      return this.$store.getters['getServerSetting']('dateFormat')
    },
    userIsAdminOrUp() {
      return this.$store.getters['user/getIsAdminOrUp']
    },
    hasMore() {
      return this.episodes.length < this.total
    }
  },
  methods: {
    fetchPage(page) {
      return this.$axios.$get(`/api/podcasts/${this.libraryItemId}/episodes?page=${page}&limit=${this.limit}&sort=newest`)
    },
    fetchFirstPage() {
      if (!this.libraryItemId) return
      this.loading = true
      this.fetchPage(0)
        .then((data) => {
          this.episodes = data.episodes
          this.total = data.total
          this.page = 0
        })
        .catch((error) => {
          console.error('Failed to load cached podcast episodes', error)
          this.$toast.error(this.$strings.ToastFailedToLoadData)
        })
        .finally(() => {
          this.loading = false
        })
    },
    refreshLoadedPages() {
      if (this.loading) return
      const requests = []
      for (let page = 0; page <= this.page; page++) {
        requests.push(this.fetchPage(page))
      }
      Promise.all(requests)
        .then((results) => {
          this.episodes = results.flatMap((data) => data.episodes)
          this.total = results[results.length - 1]?.total ?? this.total
        })
        .catch((error) => {
          console.error('Failed to refresh cached podcast episodes', error)
        })
    },
    loadMore() {
      if (this.loadingMore || !this.hasMore) return
      this.loadingMore = true
      const nextPage = this.page + 1
      this.fetchPage(nextPage)
        .then((data) => {
          // Skip rows that were already loaded in case the feed changed between requests
          const loadedIds = new Set(this.episodes.map((episode) => episode.id))
          this.episodes = this.episodes.concat(data.episodes.filter((episode) => !loadedIds.has(episode.id)))
          this.total = data.total
          this.page = nextPage
        })
        .catch((error) => {
          console.error('Failed to load more cached podcast episodes', error)
          this.$toast.error(this.$strings.ToastFailedToLoadData)
        })
        .finally(() => {
          this.loadingMore = false
        })
    },
    getDownloadPayload(episode) {
      return {
        title: episode.title,
        season: episode.season,
        episode: episode.episode,
        episodeType: episode.episodeType || 'full',
        publishedAt: episode.publishedAt,
        enclosure: {
          url: episode.enclosureURL,
          type: episode.enclosureType,
          length: episode.enclosureSize
        },
        guid: episode.guid
      }
    },
    downloadEpisode(episode) {
      if (!episode.enclosureURL || this.downloadingEpisodeIds[episode.id]) return
      this.$set(this.downloadingEpisodeIds, episode.id, true)
      this.$axios
        .$post(`/api/podcasts/${this.libraryItemId}/download-episodes`, [this.getDownloadPayload(episode)])
        .then(() => {
          this.$set(this.queuedEpisodeIds, episode.id, true)
          this.$toast.success(this.$getString('MessageEpisodesQueuedForDownload', [1]))
        })
        .catch((error) => {
          console.error('Failed to download cached podcast episode', error)
          this.$toast.error(error.response?.data || this.$strings.ToastFailedToDownloadEpisodes)
        })
        .finally(() => {
          this.$delete(this.downloadingEpisodeIds, episode.id)
        })
    }
  },
  mounted() {
    this.fetchFirstPage()
  }
}
</script>
