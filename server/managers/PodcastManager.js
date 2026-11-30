const Path = require('path')
const { randomUUID } = require('node:crypto')
const Logger = require('../Logger')
const SocketAuthority = require('../SocketAuthority')
const Database = require('../Database')
const Watcher = require('../Watcher')

const fs = require('../libs/fsExtra')

const { getPodcastFeed } = require('../utils/podcastUtils')
const fileUtils = require('../utils/fileUtils')
const { removeFile, sanitizeFilename, filePathToPOSIX, getFileTimestampsWithIno } = fileUtils
const { levenshteinDistance } = require('../utils/index')
const opmlParser = require('../utils/parsers/parseOPML')
const opmlGenerator = require('../utils/generators/opmlGenerator')
const prober = require('../utils/prober')
const ffmpegHelpers = require('../utils/ffmpegHelpers')

const TaskManager = require('./TaskManager')
const Task = require('../objects/Task')
const CoverManager = require('../managers/CoverManager')
const NotificationManager = require('../managers/NotificationManager')

const LibraryFile = require('../objects/files/LibraryFile')
const PodcastEpisodeDownload = require('../objects/PodcastEpisodeDownload')
const AudioFile = require('../objects/files/AudioFile')

const downloadRetryDelays = [30_000, 120_000, 600_000] // 30 seconds, 2 minutes, 10 minutes
const retryableStatuses = new Set([408, 429, 500, 502, 503, 504])
const retryableTransferCodes = new Set(['PODCAST_DOWNLOAD_IDLE', 'ERR_STREAM_PREMATURE_CLOSE', 'ECONNABORTED', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE'])

// compare identities of files created by this attempt
function sameDownloadFile(actual, expected) {
  return actual.isFile() && actual.dev === expected.dev && actual.ino === expected.ino && actual.size === expected.size && actual.mtimeNs === expected.mtimeNs
}

class PodcastManager {
  // initialize the single slot and its wake timer
  constructor() {
    /** @type {PodcastEpisodeDownload[]} */
    this.downloadQueue = []
    /** @type {PodcastEpisodeDownload} */
    this.currentDownload = null
    this.downloadWakeTimer = null

    this.failedCheckMap = {}
    this.MaxFailedEpisodeChecks = global.MaxFailedEpisodeChecks
  }

  getEpisodeDownloadsInQueue(libraryItemId) {
    return this.downloadQueue.filter((d) => d.libraryItemId === libraryItemId)
  }

  // remove waiting work and recheck the next wake
  clearDownloadQueue(libraryItemId = null) {
    // leave active work untouched
    if (!this.downloadQueue.length) return

    // support both global and item-scoped clear
    if (!libraryItemId) {
      Logger.info(`[PodcastManager] Clearing all downloads in queue (${this.downloadQueue.length})`)
      this.downloadQueue = []
    } else {
      const itemDownloads = this.getEpisodeDownloadsInQueue(libraryItemId)
      Logger.info(`[PodcastManager] Clearing downloads in queue for item "${libraryItemId}" (${itemDownloads.length})`)
      // retain entries belonging to other podcasts
      this.downloadQueue = this.downloadQueue.filter((d) => d.libraryItemId !== libraryItemId)
      this.emitDownloadEvent('episode_download_queue_cleared', libraryItemId)
    }

    this.pumpDownloadQueue()
  }

  /**
   *
   * @param {import('../models/LibraryItem')} libraryItem
   * @param {import('../utils/podcastUtils').RssPodcastEpisode[]} episodesToDownload
   * @param {boolean} isAutoDownload - If this download was triggered by auto download
   */
  async downloadPodcastEpisodes(libraryItem, episodesToDownload, isAutoDownload) {
    for (const ep of episodesToDownload) {
      const newPeDl = new PodcastEpisodeDownload()
      newPeDl.setData(ep, libraryItem, isAutoDownload, libraryItem.libraryId)
      this.startPodcastEpisodeDownload(newPeDl)
    }
  }

  // enqueue once across both the active slot and cooling jobs
  startPodcastEpisodeDownload(download) {
    // the same url is allowed in distinct library items
    const matches = (queued) => queued?.url === download.url && queued.libraryItemId === download.libraryItemId
    // reject duplicates even when the active slot is free
    if (matches(this.currentDownload) || this.downloadQueue.some(matches)) {
      Logger.warn(`[PodcastManager] Episode download already scheduled for "${download.episodeTitle}"`)
      return
    }

    this.downloadQueue.push(download)
    const activeAttempt = this.pumpDownloadQueue()
    // preserve the existing event for work that could not start immediately
    if (this.downloadQueue.includes(download)) {
      this.emitDownloadEvent('episode_download_queued', download.toJSONForClient())
    }
    return activeAttempt
  }

  // dispatch the first ready entry or arm one wake for the earliest retry
  pumpDownloadQueue() {
    clearTimeout(this.downloadWakeTimer)
    this.downloadWakeTimer = null
    // active work always owns the slot until cleanup finishes
    if (this.currentDownload) return

    const now = Date.now()
    let nextWake = Infinity
    // retain insertion order among eligible entries
    const index = this.downloadQueue.findIndex((download) => {
      nextWake = Math.min(nextWake, download.readyAt)
      return download.readyAt <= now
    })
    // claim the slot before any external calls
    if (index !== -1) {
      const [download] = this.downloadQueue.splice(index, 1)
      this.currentDownload = download
      return this.runDownloadAttempt(download)
    }

    // an empty queue has nothing to wake
    if (Number.isFinite(nextWake)) {
      // re-read the queue instead of capturing a job that might be cleared
      const timer = setTimeout(() => {
        // ignore a replaced wake callback
        if (this.downloadWakeTimer === timer) this.pumpDownloadQueue()
      }, nextWake - now)
      this.downloadWakeTimer = timer
      timer.unref()
    }
  }

  // isolate queue liveness from socket delivery
  emitDownloadEvent(event, payload) {
    try {
      SocketAuthority.emitter(event, payload)
    } catch (error) {
      Logger.error(`[PodcastManager] Could not emit ${event}`, error)
    }
  }

  // retry only known transient transport failures
  getDownloadRetryAt(download, error) {
    const delay = downloadRetryDelays[download.retryCount]
    // do not requeue local failures or exhausted jobs
    if (!delay || !error || error.podcastDownloadRetryable === false) return null
    const status = error.response?.status
    const retryable = status ? retryableStatuses.has(status) : retryableTransferCodes.has(error.code)
    return retryable ? Date.now() + delay : null
  }

  // hold the slot across transfer, registration and resource cleanup
  async runDownloadAttempt(download) {
    let task
    const attempt = { dir: null, ignoringDir: false, stagingDir: null, finalFile: null, episodeInserted: false }
    let success = false
    let retryAt = null

    try {
      download.setStarted()
      task = new Task()
      task.setData(
        'download-podcast-episode',
        { text: 'Downloading episode', key: 'MessageDownloadingEpisode' },
        {
          text: `Downloading episode "${download.episodeTitle}".`,
          key: 'MessageTaskDownloadingEpisodeDescription',
          subs: [download.episodeTitle]
        },
        false,
        { libraryId: download.libraryId, libraryItemId: download.libraryItemId }
      )
      TaskManager.addTask(task)
      this.emitDownloadEvent('episode_download_started', download.toJSONForClient())

      const dir = download.libraryItem.path
      attempt.dir = dir
      Watcher.addIgnoreDir(dir)
      attempt.ignoringDir = true
      // create only this podcast folder, not missing library parents
      if (!(await fs.pathExists(dir))) {
        try {
          await fs.mkdir(dir)
        } catch (error) {
          // another operation may have created the folder in the meantime
          if (error.code !== 'EEXIST') throw error
        }
      }
      attempt.stagingDir = await fs.mkdtemp(Path.join(dir, '.abs-podcast-'))

      let stagedPath = Path.join(attempt.stagingDir, `tagged.${download.fileExtension}`)
      const tagged = await ffmpegHelpers.downloadPodcastEpisode(download, stagedPath)
      let audioFile = tagged.success ? await this.probeStagedPodcastAudio(stagedPath) : null

      // request failures bypass the inline compatibility fallback
      if (tagged.isRequestError) {
        retryAt = this.getDownloadRetryAt(download, tagged.error)
      } else if (!audioFile) {
        // processing errors can still succeed without tagging in this attempt
        Logger.info('[PodcastManager] Retrying episode download without tagging')
        stagedPath = Path.join(attempt.stagingDir, `untagged.${download.fileExtension}`)
        let transferred = false
        try {
          await fileUtils.downloadFile(download.url, stagedPath, null, { idleTimeout: fileUtils.getPodcastDownloadIdleTimeout() })
          transferred = true
        } catch (error) {
          retryAt = this.getDownloadRetryAt(download, error)
          Logger.error(`[PodcastManager] Untagged episode download failed (${error?.response?.status || error?.code || 'unknown'})`)
        }
        // never probe a failed transfer's staging file
        if (transferred) audioFile = await this.probeStagedPodcastAudio(stagedPath)
      }

      // only verified media can be published and registered
      if (audioFile) {
        const libraryItem = await Database.libraryItemModel.getExpandedById(download.libraryItemId)
        // a deleted podcast no longer has an episode target
        if (!libraryItem) throw new Error('Podcast library item no longer exists')

        await this.publishPodcastDownload(download, attempt, stagedPath)
        const libraryFile = new LibraryFile()
        await libraryFile.setDataFromPath(download.targetPath, download.targetRelPath)
        audioFile.ino = libraryFile.ino
        audioFile.metadata = libraryFile.metadata.clone()

        const podcastEpisode = await Database.podcastEpisodeModel.createFromRssPodcastEpisode(download.rssPodcastEpisode, libraryItem.media.id, audioFile)
        // keep audio once the database row references it
        attempt.episodeInserted = true
        await this.finishPodcastEpisodeRegistration(download, libraryItem, libraryFile, podcastEpisode)
        success = true
        Logger.info(`[PodcastManager] Successfully downloaded podcast episode "${download.episodeTitle}"`)
      }
    } catch (error) {
      Logger.error('[PodcastManager] Podcast download attempt failed', error)
    } finally {
      try {
        await this.releasePodcastDownloadFiles(attempt)
      } finally {
        this.finishPodcastDownloadAttempt(download, task, success, retryAt)
      }
    }
  }

  // validate staged audio before giving it a final library path
  async probeStagedPodcastAudio(stagedPath) {
    const libraryFile = new LibraryFile()
    await libraryFile.setDataFromPath(stagedPath, Path.basename(stagedPath))
    return this.probeAudioFile(libraryFile)
  }

  // expose complete staged audio without replacing another writer's file
  async publishPodcastDownload(download, attempt, stagedPath) {
    const stagedFile = await fs.lstat(stagedPath, { bigint: true })
    // try the usual name first and bound any unexpected collision series
    for (let collision = 0; collision < 10; collision++) {
      const path = download.targetPath
      Watcher.ignoreFilePathsDownloading.add(path)
      try {
        // create the final name atomically on the staging volume
        await fs.link(stagedPath, path)
      } catch (error) {
        Watcher.ignoreFilePathsDownloading.delete(path)
        // fail safely on volumes that cannot link rather than copying or replacing
        if (error.code !== 'EEXIST') throw new Error('Could not publish podcast audio with an exclusive hard link', { cause: error })
        download.setAppendRandomId(true, download.appendRandomId ? randomUUID() : download.id)
        continue
      }

      attempt.finalFile = { path, identity: stagedFile }
      return
    }
    throw new Error('Could not publish podcast audio under a unique name')
  }

  // remove only audio captured from the public path and verified as ours
  async removeUnregisteredPodcastAudio(finalFile, dir) {
    let recoveryDir
    let capturedPath
    try {
      const actual = await fs.lstat(finalFile.path, { bigint: true })
      // leave already-replaced paths alone without moving them
      if (!sameDownloadFile(actual, finalFile.identity)) return
      recoveryDir = await fs.mkdtemp(Path.join(dir, '.abs-podcast-recovery-'))
      const recoveryPath = Path.join(recoveryDir, Path.basename(finalFile.path))
      await fs.rename(finalFile.path, recoveryPath)
      capturedPath = recoveryPath

      const captured = await fs.lstat(capturedPath, { bigint: true })
      // restore a concurrent replacement without overwriting a newer file
      if (!sameDownloadFile(captured, finalFile.identity)) {
        // keep unsupported entry types at the recovery path
        if (!captured.isFile()) throw new Error('Captured replacement is not a regular file')
        await fs.link(capturedPath, finalFile.path)
      }

      await fs.unlink(capturedPath)
      capturedPath = null
    } catch (error) {
      // never discard a captured file if restoration or verification failed
      if (capturedPath) Logger.error(`[PodcastManager] Podcast audio retained for recovery at "${capturedPath}"`, error)
      else if (error.code !== 'ENOENT') Logger.error('[PodcastManager] Could not remove podcast download target', error)
    } finally {
      // remove only an empty recovery directory, separate from attempt staging
      if (recoveryDir && !capturedPath) {
        try {
          await fs.rmdir(recoveryDir)
        } catch (error) {
          Logger.error('[PodcastManager] Could not remove empty podcast recovery directory', error)
        }
      }
    }
  }

  // clean attempt-owned paths before releasing watcher exclusions
  async releasePodcastDownloadFiles(attempt) {
    const finalFile = attempt.finalFile
    // pin the original inode until cleanup of the public path finishes
    if (finalFile && !attempt.episodeInserted) await this.removeUnregisteredPodcastAudio(finalFile, attempt.dir)

    // staging is private even if removal fails
    if (attempt.stagingDir) {
      try {
        await fs.remove(attempt.stagingDir)
      } catch (error) {
        Logger.error('[PodcastManager] Could not remove podcast download staging directory', error)
      }
    }
    // stop ignoring a final path once file cleanup is done
    if (finalFile) Watcher.ignoreFilePathsDownloading.delete(finalFile.path)

    // keep the watcher's normal post-download grace
    if (attempt.ignoringDir) {
      try {
        Watcher.removeIgnoreDir(attempt.dir)
      } catch (error) {
        Logger.error('[PodcastManager] Could not release podcast folder watcher exclusion', error)
      }
    }
  }

  // report one attempt outcome and keep the queue moving
  finishPodcastDownloadAttempt(download, task, success, retryAt) {
    const retrying = !success && retryAt !== null
    try {
      // an interim failure only removes the active row
      if (!retrying) download.setFinished(success)
      // the task manager hides a completed nonfailed attempt
      if (task) {
        try {
          // only terminal failures show the failed task
          if (success || retrying) task.setFinished()
          else task.setFailed({ text: 'Failed', key: 'MessageTaskFailed' })
          TaskManager.taskFinished(task)
        } catch (error) {
          Logger.error('[PodcastManager] Could not report podcast download task', error)
        }
      }
      this.emitDownloadEvent('episode_download_finished', download.toJSONForClient())
    } finally {
      this.currentDownload = null
      // append the same job only after the active row was removed
      if (retrying) {
        download.scheduleRetry(retryAt)
        this.downloadQueue.push(download)
        Logger.info(`[PodcastManager] Queued podcast retry ${download.retryCount}/${downloadRetryDelays.length} (delay ${Math.max(0, retryAt - Date.now())} ms)`)
        this.emitDownloadEvent('episode_download_queued', download.toJSONForClient())
      }
      this.pumpDownloadQueue()
    }
  }

  // update the library after the episode insert succeeds
  async finishPodcastEpisodeRegistration(download, libraryItem, libraryFile, podcastEpisode) {
    libraryItem.libraryFiles.push(libraryFile.toJSON())
    // Re-calculating library item size because this wasnt being updated properly for podcasts in v2.20.0 and below
    let libraryItemSize = 0
    libraryItem.libraryFiles.forEach((lf) => {
      if (lf.metadata.size && !isNaN(lf.metadata.size)) {
        libraryItemSize += Number(lf.metadata.size)
      }
    })
    libraryItem.size = libraryItemSize
    libraryItem.changed('libraryFiles', true)

    libraryItem.media.podcastEpisodes.push(podcastEpisode)

    // retention and notifications apply only to automatic downloads
    if (download.isAutoDownload) {
      // Check setting maxEpisodesToKeep and remove episode if necessary
      const numEpisodesWithPubDate = libraryItem.media.podcastEpisodes.filter((ep) => !!ep.publishedAt).length
      if (libraryItem.media.maxEpisodesToKeep && numEpisodesWithPubDate > libraryItem.media.maxEpisodesToKeep) {
        Logger.info(`[PodcastManager] # of episodes (${numEpisodesWithPubDate}) exceeds max episodes to keep (${libraryItem.media.maxEpisodesToKeep})`)
        const episodeToRemove = await this.getRemoveOldestEpisode(libraryItem, podcastEpisode.id)
        if (episodeToRemove) {
          // Remove episode from playlists
          await Database.playlistModel.removeMediaItemsFromPlaylists([episodeToRemove.id])
          // Remove media progress for this episode
          await Database.mediaProgressModel.destroy({
            where: {
              mediaItemId: episodeToRemove.id
            }
          })
          await episodeToRemove.destroy()
          libraryItem.media.podcastEpisodes = libraryItem.media.podcastEpisodes.filter((ep) => ep.id !== episodeToRemove.id)

          // Remove library file
          libraryItem.libraryFiles = libraryItem.libraryFiles.filter((lf) => lf.ino !== episodeToRemove.audioFile.ino)
        }
      }
    }

    await libraryItem.save()

    if (libraryItem.media.numEpisodes !== libraryItem.media.podcastEpisodes.length) {
      libraryItem.media.numEpisodes = libraryItem.media.podcastEpisodes.length
      await libraryItem.media.save()
    }

    SocketAuthority.libraryItemEmitter('item_updated', libraryItem)
    const podcastEpisodeExpanded = podcastEpisode.toOldJSONExpanded(libraryItem.id)
    podcastEpisodeExpanded.libraryItem = libraryItem.toOldJSONExpanded()
    SocketAuthority.emitter('episode_added', podcastEpisodeExpanded)

    // notify only for automatic downloads
    if (download.isAutoDownload) {
      // notification delivery must not hold the download slot
      void NotificationManager.onPodcastEpisodeDownloaded(libraryItem, podcastEpisode).catch((error) => {
        Logger.error('[PodcastManager] Could not send podcast download notification', error)
      })
    }
  }

  /**
   * Find oldest episode publishedAt and delete the audio file
   *
   * @param {import('../models/LibraryItem').LibraryItemExpanded} libraryItem
   * @param {string} episodeIdJustDownloaded
   * @returns {Promise<import('../models/PodcastEpisode')|null>} - Returns the episode to remove
   */
  async getRemoveOldestEpisode(libraryItem, episodeIdJustDownloaded) {
    let smallestPublishedAt = 0
    /** @type {import('../models/PodcastEpisode')} */
    let oldestEpisode = null

    /** @type {import('../models/PodcastEpisode')[]} */
    const podcastEpisodes = libraryItem.media.podcastEpisodes

    for (const ep of podcastEpisodes) {
      if (ep.id === episodeIdJustDownloaded || !ep.publishedAt) continue

      if (!smallestPublishedAt || ep.publishedAt < smallestPublishedAt) {
        smallestPublishedAt = ep.publishedAt
        oldestEpisode = ep
      }
    }

    if (oldestEpisode?.audioFile) {
      Logger.info(`[PodcastManager] Deleting oldest episode "${oldestEpisode.title}"`)
      const successfullyDeleted = await removeFile(oldestEpisode.audioFile.metadata.path)
      if (successfullyDeleted) {
        return oldestEpisode
      } else {
        Logger.warn(`[PodcastManager] Failed to remove oldest episode "${oldestEpisode.title}"`)
      }
    }
    return null
  }

  /**
   *
   * @param {LibraryFile} libraryFile
   * @returns {Promise<AudioFile|null>}
   */
  async probeAudioFile(libraryFile) {
    const path = libraryFile.metadata.path
    const mediaProbeData = await prober.probe(path)
    if (mediaProbeData.error) {
      Logger.error(`[PodcastManager] Podcast Episode downloaded but failed to probe "${path}"`, mediaProbeData.error)
      return null
    }
    const newAudioFile = new AudioFile()
    newAudioFile.setDataFromProbe(libraryFile, mediaProbeData)
    newAudioFile.index = 1
    return newAudioFile
  }

  /**
   *
   * @param {import('../models/LibraryItem')} libraryItem
   * @returns {Promise<boolean>} - Returns false if auto download episodes was disabled (disabled if reaches max failed checks)
   */
  async runEpisodeCheck(libraryItem) {
    const lastEpisodeCheck = libraryItem.media.lastEpisodeCheck?.valueOf() || 0
    const latestEpisodePublishedAt = libraryItem.media.getLatestEpisodePublishedAt()

    Logger.info(`[PodcastManager] runEpisodeCheck: "${libraryItem.media.title}" | Last check: ${new Date(lastEpisodeCheck)} | ${latestEpisodePublishedAt ? `Latest episode pubDate: ${new Date(latestEpisodePublishedAt)}` : 'No latest episode'}`)

    // Use latest episode pubDate if exists OR fallback to using lastEpisodeCheck
    //    lastEpisodeCheck will be the current time when adding a new podcast
    const dateToCheckForEpisodesAfter = latestEpisodePublishedAt || lastEpisodeCheck
    Logger.debug(`[PodcastManager] runEpisodeCheck: "${libraryItem.media.title}" checking for episodes after ${new Date(dateToCheckForEpisodesAfter)}`)

    const newEpisodes = await this.checkPodcastForNewEpisodes(libraryItem, dateToCheckForEpisodesAfter, libraryItem.media.maxNewEpisodesToDownload)
    Logger.debug(`[PodcastManager] runEpisodeCheck: ${newEpisodes?.length || 'N/A'} episodes found`)

    if (!newEpisodes) {
      // Failed
      // Allow up to MaxFailedEpisodeChecks failed attempts before disabling auto download
      if (!this.failedCheckMap[libraryItem.id]) this.failedCheckMap[libraryItem.id] = 0
      this.failedCheckMap[libraryItem.id]++
      if (this.MaxFailedEpisodeChecks !== 0 && this.failedCheckMap[libraryItem.id] >= this.MaxFailedEpisodeChecks) {
        Logger.error(`[PodcastManager] runEpisodeCheck ${this.failedCheckMap[libraryItem.id]} failed attempts at checking episodes for "${libraryItem.media.title}" - disabling auto download`)
        void NotificationManager.onRSSFeedDisabled(libraryItem.media.feedURL, this.failedCheckMap[libraryItem.id], libraryItem.media.title)
        libraryItem.media.autoDownloadEpisodes = false
        delete this.failedCheckMap[libraryItem.id]
      } else {
        Logger.warn(`[PodcastManager] runEpisodeCheck ${this.failedCheckMap[libraryItem.id]} failed attempts at checking episodes for "${libraryItem.media.title}"`)
        void NotificationManager.onRSSFeedFailed(libraryItem.media.feedURL, this.failedCheckMap[libraryItem.id], libraryItem.media.title)
      }
    } else if (newEpisodes.length) {
      delete this.failedCheckMap[libraryItem.id]
      Logger.info(`[PodcastManager] Found ${newEpisodes.length} new episodes for podcast "${libraryItem.media.title}" - starting download`)
      this.downloadPodcastEpisodes(libraryItem, newEpisodes, true)
    } else {
      delete this.failedCheckMap[libraryItem.id]
      Logger.debug(`[PodcastManager] No new episodes for "${libraryItem.media.title}"`)
    }

    libraryItem.media.lastEpisodeCheck = new Date()
    await libraryItem.media.save()

    libraryItem.changed('updatedAt', true)
    await libraryItem.save()

    SocketAuthority.libraryItemEmitter('item_updated', libraryItem)

    return libraryItem.media.autoDownloadEpisodes
  }

  /**
   *
   * @param {import('../models/LibraryItem')} podcastLibraryItem
   * @param {number} dateToCheckForEpisodesAfter - Unix timestamp
   * @param {number} maxNewEpisodes
   * @returns {Promise<import('../utils/podcastUtils').RssPodcastEpisode[]|null>}
   */
  async checkPodcastForNewEpisodes(podcastLibraryItem, dateToCheckForEpisodesAfter, maxNewEpisodes = 3) {
    if (!podcastLibraryItem.media.feedURL) {
      Logger.error(`[PodcastManager] checkPodcastForNewEpisodes no feed url for ${podcastLibraryItem.media.title} (ID: ${podcastLibraryItem.id})`)
      return null
    }
    const feed = await Promise.race([
      getPodcastFeed(podcastLibraryItem.media.feedURL),
      new Promise((_, reject) =>
        // The added second is to make sure that axios can fail first and only falls back later
        setTimeout(() => reject(new Error('Timeout. getPodcastFeed seemed to timeout but not triggering the timeout.')), global.PodcastDownloadTimeout + 1000)
      )
    ]).catch((error) => {
      Logger.error(`[PodcastManager] checkPodcastForNewEpisodes failed to fetch feed for ${podcastLibraryItem.media.title} (ID: ${podcastLibraryItem.id}):`, error)
      return null
    })

    if (!feed?.episodes) {
      Logger.error(`[PodcastManager] checkPodcastForNewEpisodes invalid feed payload for ${podcastLibraryItem.media.title} (ID: ${podcastLibraryItem.id})`, feed)
      return null
    }

    // Filter new and not already has
    let newEpisodes = feed.episodes.filter((ep) => ep.publishedAt > dateToCheckForEpisodesAfter && !podcastLibraryItem.media.checkHasEpisodeByFeedEpisode(ep))

    if (maxNewEpisodes > 0) {
      newEpisodes = newEpisodes.slice(0, maxNewEpisodes)
    }

    return newEpisodes
  }

  /**
   *
   * @param {import('../models/LibraryItem')} libraryItem
   * @param {*} maxEpisodesToDownload
   * @returns {Promise<import('../utils/podcastUtils').RssPodcastEpisode[]>}
   */
  async checkAndDownloadNewEpisodes(libraryItem, maxEpisodesToDownload) {
    const lastEpisodeCheck = libraryItem.media.lastEpisodeCheck?.valueOf() || 0
    const lastEpisodeCheckDate = lastEpisodeCheck > 0 ? libraryItem.media.lastEpisodeCheck : 'Never'
    Logger.info(`[PodcastManager] checkAndDownloadNewEpisodes for "${libraryItem.media.title}" - Last episode check: ${lastEpisodeCheckDate}`)

    const newEpisodes = await this.checkPodcastForNewEpisodes(libraryItem, lastEpisodeCheck, maxEpisodesToDownload)
    if (newEpisodes?.length) {
      Logger.info(`[PodcastManager] Found ${newEpisodes.length} new episodes for podcast "${libraryItem.media.title}" - starting download`)
      this.downloadPodcastEpisodes(libraryItem, newEpisodes, false)
    } else {
      Logger.info(`[PodcastManager] No new episodes found for podcast "${libraryItem.media.title}"`)
    }

    libraryItem.media.lastEpisodeCheck = new Date()
    await libraryItem.media.save()

    libraryItem.changed('updatedAt', true)
    await libraryItem.save()

    SocketAuthority.libraryItemEmitter('item_updated', libraryItem)

    return newEpisodes || []
  }

  async findEpisode(rssFeedUrl, searchTitle) {
    const feed = await getPodcastFeed(rssFeedUrl).catch(() => {
      return null
    })
    if (!feed || !feed.episodes) {
      return null
    }

    const matches = []
    feed.episodes.forEach((ep) => {
      if (!ep.title) return

      const epTitle = ep.title.toLowerCase().trim()
      if (epTitle === searchTitle) {
        matches.push({
          episode: ep,
          levenshtein: 0
        })
      } else {
        const levenshtein = levenshteinDistance(searchTitle, epTitle, true)
        if (levenshtein <= 6 && epTitle.length > levenshtein) {
          matches.push({
            episode: ep,
            levenshtein
          })
        }
      }
    })
    return matches.sort((a, b) => a.levenshtein - b.levenshtein)
  }

  getParsedOPMLFileFeeds(opmlText) {
    return opmlParser.parse(opmlText)
  }

  async getOPMLFeeds(opmlText) {
    const extractedFeeds = opmlParser.parse(opmlText)
    if (!extractedFeeds?.length) {
      Logger.error('[PodcastManager] getOPMLFeeds: No RSS feeds found in OPML')
      return {
        error: 'No RSS feeds found in OPML'
      }
    }

    const rssFeedData = []

    for (let feed of extractedFeeds) {
      const feedData = await getPodcastFeed(feed.feedUrl, true)
      if (feedData) {
        feedData.metadata.feedUrl = feed.feedUrl
        rssFeedData.push(feedData)
      }
    }

    return {
      feeds: rssFeedData
    }
  }

  /**
   * OPML file string for podcasts in a library
   * @param {import('../models/Podcast')[]} podcasts
   * @returns {string} XML string
   */
  generateOPMLFileText(podcasts) {
    return opmlGenerator.generate(podcasts)
  }

  getDownloadQueueDetails(libraryId = null) {
    let _currentDownload = this.currentDownload
    if (libraryId && _currentDownload?.libraryId !== libraryId) _currentDownload = null

    return {
      currentDownload: _currentDownload?.toJSONForClient(),
      queue: this.downloadQueue.filter((item) => !libraryId || item.libraryId === libraryId).map((item) => item.toJSONForClient())
    }
  }

  /**
   *
   * @param {string[]} rssFeedUrls
   * @param {import('../models/LibraryFolder')} folder
   * @param {boolean} autoDownloadEpisodes
   * @param {import('../managers/CronManager')} cronManager
   */
  async createPodcastsFromFeedUrls(rssFeedUrls, folder, autoDownloadEpisodes, cronManager) {
    const taskTitleString = {
      text: 'OPML import',
      key: 'MessageTaskOpmlImport'
    }
    const taskDescriptionString = {
      text: `Creating podcasts from ${rssFeedUrls.length} RSS feeds`,
      key: 'MessageTaskOpmlImportDescription',
      subs: [rssFeedUrls.length]
    }
    const task = TaskManager.createAndAddTask('opml-import', taskTitleString, taskDescriptionString, true, null)
    let numPodcastsAdded = 0
    Logger.info(`[PodcastManager] createPodcastsFromFeedUrls: Importing ${rssFeedUrls.length} RSS feeds to folder "${folder.path}"`)
    for (const feedUrl of rssFeedUrls) {
      const feed = await getPodcastFeed(feedUrl).catch(() => null)
      if (!feed?.episodes) {
        const taskTitleStringFeed = {
          text: 'OPML import feed',
          key: 'MessageTaskOpmlImportFeed'
        }
        const taskDescriptionStringFeed = {
          text: `Importing RSS feed "${feedUrl}"`,
          key: 'MessageTaskOpmlImportFeedDescription',
          subs: [feedUrl]
        }
        const taskErrorString = {
          text: 'Failed to get podcast feed',
          key: 'MessageTaskOpmlImportFeedFailed'
        }
        TaskManager.createAndEmitFailedTask('opml-import-feed', taskTitleStringFeed, taskDescriptionStringFeed, taskErrorString)
        Logger.error(`[PodcastManager] createPodcastsFromFeedUrls: Failed to get podcast feed for "${feedUrl}"`)
        continue
      }

      const podcastFilename = sanitizeFilename(feed.metadata.title)
      const podcastPath = filePathToPOSIX(`${folder.path}/${podcastFilename}`)
      // Check if a library item with this podcast folder exists already
      const existingLibraryItem =
        (await Database.libraryItemModel.count({
          where: {
            path: podcastPath
          }
        })) > 0
      if (existingLibraryItem) {
        Logger.error(`[PodcastManager] createPodcastsFromFeedUrls: Podcast already exists at path "${podcastPath}"`)
        const taskTitleStringFeed = {
          text: 'OPML import feed',
          key: 'MessageTaskOpmlImportFeed'
        }
        const taskDescriptionStringPodcast = {
          text: `Creating podcast "${feed.metadata.title}"`,
          key: 'MessageTaskOpmlImportFeedPodcastDescription',
          subs: [feed.metadata.title]
        }
        const taskErrorString = {
          text: 'Podcast already exists at path',
          key: 'MessageTaskOpmlImportFeedPodcastExists'
        }
        TaskManager.createAndEmitFailedTask('opml-import-feed', taskTitleStringFeed, taskDescriptionStringPodcast, taskErrorString)
        continue
      }

      const successCreatingPath = await fs
        .ensureDir(podcastPath)
        .then(() => true)
        .catch((error) => {
          Logger.error(`[PodcastManager] Failed to ensure podcast dir "${podcastPath}"`, error)
          return false
        })
      if (!successCreatingPath) {
        Logger.error(`[PodcastManager] createPodcastsFromFeedUrls: Failed to create podcast folder at "${podcastPath}"`)
        const taskTitleStringFeed = {
          text: 'OPML import feed',
          key: 'MessageTaskOpmlImportFeed'
        }
        const taskDescriptionStringPodcast = {
          text: `Creating podcast "${feed.metadata.title}"`,
          key: 'MessageTaskOpmlImportFeedPodcastDescription',
          subs: [feed.metadata.title]
        }
        const taskErrorString = {
          text: 'Failed to create podcast folder',
          key: 'MessageTaskOpmlImportFeedPodcastFailed'
        }
        TaskManager.createAndEmitFailedTask('opml-import-feed', taskTitleStringFeed, taskDescriptionStringPodcast, taskErrorString)
        continue
      }

      let newLibraryItem = null
      const transaction = await Database.sequelize.transaction()
      try {
        const libraryItemFolderStats = await getFileTimestampsWithIno(podcastPath)

        const podcastPayload = {
          autoDownloadEpisodes,
          metadata: {
            title: feed.metadata.title,
            author: feed.metadata.author,
            description: feed.metadata.description,
            releaseDate: '',
            genres: [...feed.metadata.categories],
            feedUrl: feed.metadata.feedUrl,
            imageUrl: feed.metadata.image,
            itunesPageUrl: '',
            itunesId: '',
            itunesArtistId: '',
            language: '',
            numEpisodes: feed.numEpisodes
          }
        }
        const podcast = await Database.podcastModel.createFromRequest(podcastPayload, transaction)

        newLibraryItem = await Database.libraryItemModel.create(
          {
            ino: libraryItemFolderStats.ino,
            path: podcastPath,
            relPath: podcastFilename,
            mediaId: podcast.id,
            mediaType: 'podcast',
            isFile: false,
            isMissing: false,
            isInvalid: false,
            mtime: libraryItemFolderStats.mtimeMs || 0,
            ctime: libraryItemFolderStats.ctimeMs || 0,
            birthtime: libraryItemFolderStats.birthtimeMs || 0,
            size: 0,
            libraryFiles: [],
            extraData: {},
            libraryId: folder.libraryId,
            libraryFolderId: folder.id,
            title: podcast.title,
            titleIgnorePrefix: podcast.titleIgnorePrefix
          },
          { transaction }
        )

        await transaction.commit()
      } catch (error) {
        await transaction.rollback()
        Logger.error(`[PodcastManager] createPodcastsFromFeedUrls: Failed to create podcast library item for "${feed.metadata.title}"`, error)
        const taskTitleStringFeed = {
          text: 'OPML import feed',
          key: 'MessageTaskOpmlImportFeed'
        }
        const taskDescriptionStringPodcast = {
          text: `Creating podcast "${feed.metadata.title}"`,
          key: 'MessageTaskOpmlImportFeedPodcastDescription',
          subs: [feed.metadata.title]
        }
        const taskErrorString = {
          text: 'Failed to create podcast library item',
          key: 'MessageTaskOpmlImportFeedPodcastFailed'
        }
        TaskManager.createAndEmitFailedTask('opml-import-feed', taskTitleStringFeed, taskDescriptionStringPodcast, taskErrorString)
        continue
      }

      newLibraryItem.media = await newLibraryItem.getMediaExpanded()

      // Download and save cover image
      if (typeof feed.metadata.image === 'string' && feed.metadata.image.startsWith('http')) {
        // Podcast cover will always go into library item folder
        const coverResponse = await CoverManager.downloadCoverFromUrlNew(feed.metadata.image, newLibraryItem.id, newLibraryItem.path, true)
        if (coverResponse.error) {
          Logger.error(`[PodcastManager] Download cover error from "${feed.metadata.image}": ${coverResponse.error}`)
        } else if (coverResponse.cover) {
          const coverImageFileStats = await getFileTimestampsWithIno(coverResponse.cover)
          if (!coverImageFileStats) {
            Logger.error(`[PodcastManager] Failed to get cover image stats for "${coverResponse.cover}"`)
          } else {
            // Add libraryFile to libraryItem and coverPath to podcast
            const newLibraryFile = {
              ino: coverImageFileStats.ino,
              fileType: 'image',
              addedAt: Date.now(),
              updatedAt: Date.now(),
              metadata: {
                filename: Path.basename(coverResponse.cover),
                ext: Path.extname(coverResponse.cover).slice(1),
                path: coverResponse.cover,
                relPath: Path.basename(coverResponse.cover),
                size: coverImageFileStats.size,
                mtimeMs: coverImageFileStats.mtimeMs || 0,
                ctimeMs: coverImageFileStats.ctimeMs || 0,
                birthtimeMs: coverImageFileStats.birthtimeMs || 0
              }
            }
            newLibraryItem.libraryFiles.push(newLibraryFile)
            newLibraryItem.changed('libraryFiles', true)
            await newLibraryItem.save()

            newLibraryItem.media.coverPath = coverResponse.cover
            await newLibraryItem.media.save()
          }
        }
      }

      SocketAuthority.libraryItemEmitter('item_added', newLibraryItem)

      // Turn on podcast auto download cron if not already on
      if (newLibraryItem.media.autoDownloadEpisodes) {
        cronManager.checkUpdatePodcastCron(newLibraryItem)
      }

      numPodcastsAdded++
    }

    const taskFinishedString = {
      text: `Added ${numPodcastsAdded} podcasts`,
      key: 'MessageTaskOpmlImportFinished',
      subs: [numPodcastsAdded]
    }
    task.setFinished(taskFinishedString)
    TaskManager.taskFinished(task)
    Logger.info(`[PodcastManager] createPodcastsFromFeedUrls: Finished OPML import. Created ${numPodcastsAdded} podcasts out of ${rssFeedUrls.length} RSS feed URLs`)
  }
}
module.exports = PodcastManager
