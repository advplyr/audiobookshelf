const Path = require('path')
const Module = require('module')
const Sequelize = require('sequelize')
const express = require('express')
const http = require('http')
const util = require('util')
const fs = require('./libs/fsExtra')
const cookieParser = require('cookie-parser')
const axios = require('axios')

const { version, clientReactRelease } = require('../package.json')

// Utils
const is = require('./libs/requestIp/isJs')
const fileUtils = require('./utils/fileUtils')
const { sweepUploadTempFiles } = require('./utils/fileUploadMiddleware')
const { toNumber } = require('./utils/index')
const { getRequestOrigin } = require('./utils/requestUtils')
const Logger = require('./Logger')

const Auth = require('./Auth')
const Watcher = require('./Watcher')
const Database = require('./Database')
const SocketAuthority = require('./SocketAuthority')

const ApiRouter = require('./routers/ApiRouter')
const HlsRouter = require('./routers/HlsRouter')
const PublicRouter = require('./routers/PublicRouter')

const LogManager = require('./managers/LogManager')
const EmailManager = require('./managers/EmailManager')
const AbMergeManager = require('./managers/AbMergeManager')
const CacheManager = require('./managers/CacheManager')
const BackupManager = require('./managers/BackupManager')
const PlaybackSessionManager = require('./managers/PlaybackSessionManager')
const PodcastManager = require('./managers/PodcastManager')
const AudioMetadataMangaer = require('./managers/AudioMetadataManager')
const RssFeedManager = require('./managers/RssFeedManager')
const CronManager = require('./managers/CronManager')
const ApiCacheManager = require('./managers/ApiCacheManager')
const BinaryManager = require('./managers/BinaryManager')
const ShareManager = require('./managers/ShareManager')
const LibraryScanner = require('./scanner/LibraryScanner')

//Import the main Passport and Express-Session library
const passport = require('passport')
const expressSession = require('express-session')
const MemoryStore = require('./libs/memorystore')

/**
 * Normalize to '' (root) or '/segment' with no trailing slash.
 * Matches audiobookshelf-client-react `src/lib/basePath.ts`.
 * @param {string|null|undefined} basePath
 * @returns {string}
 */
function normalizeBasePath(basePath) {
  if (!basePath) return ''

  const trimmed = basePath.trim()
  if (!trimmed || trimmed === '/') return ''

  const withLeadingSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  return withLeadingSlash.endsWith('/') ? withLeadingSlash.slice(0, -1) : withLeadingSlash
}

/**
 * `next()` for a custom server is a NextCustomServer wrapper. After prepare(),
 * `.server` is another NextServer wrapper; the Node server with `nextConfig` is
 * one more `.server` down. Older react clients have no basePath and must keep
 * Express-stripped URLs.
 */
/**
 * Next 16's production custom server loads `start-server.js` during prepare().
 * That file loads `app-info-log.js`, which requires `inspector` at module scope
 * to print a debugger URL. pkg's Node binary has no inspector, and calling the
 * real builtin throws ERR_INSPECTOR_NOT_AVAILABLE. Return a stub instead of
 * calling it. Outside pkg, Next gets the real module.
 */
function inspectorStub() {
  const stub = {
    url: () => undefined,
    open() {},
    close() {},
    waitForDebugger() {},
    console
  }
  stub.Session = class Session {
    connect() {}
    disconnect() {}
    post(_method, callback) {
      if (typeof callback === 'function') callback(null, {})
    }
  }
  return stub
}

function isInspectorRequest(id) {
  return id === 'inspector' || id === 'node:inspector'
}

function allowPkgWithoutInspector() {
  if (!process.pkg || Module.prototype.require.__absInspectorPatched) return
  const originalRequire = Module.prototype.require
  const originalLoad = Module._load
  function requireWithInspectorFallback(id) {
    if (isInspectorRequest(id)) return inspectorStub()
    return originalRequire.apply(this, arguments)
  }
  requireWithInspectorFallback.__absInspectorPatched = true
  Module.prototype.require = requireWithInspectorFallback
  Module._load = function (request, parent, isMain) {
    if (isInspectorRequest(request)) return inspectorStub()
    return originalLoad.call(this, request, parent, isMain)
  }
}

function getPreparedNextBasePath(nextApp) {
  const nodeServer = nextApp.server?.server
  const basePath = nodeServer?.nextConfig?.basePath
  return typeof basePath === 'string' ? basePath : ''
}

class Server {
  constructor(SOURCE, PORT, HOST, CONFIG_PATH, METADATA_PATH, ROUTER_BASE_PATH) {
    this.Port = PORT
    this.Host = HOST
    global.Source = SOURCE
    global.isWin = process.platform === 'win32'
    global.ConfigPath = fileUtils.filePathToPOSIX(Path.normalize(CONFIG_PATH))
    global.MetadataPath = fileUtils.filePathToPOSIX(Path.normalize(METADATA_PATH))
    global.RouterBasePath = normalizeBasePath(ROUTER_BASE_PATH)
    global.XAccel = process.env.USE_X_ACCEL
    global.AllowCors = process.env.ALLOW_CORS === '1'

    if (process.env.EXP_PROXY_SUPPORT === '1') {
      // https://github.com/advplyr/audiobookshelf/pull/3754
      Logger.info(`[Server] Experimental Proxy Support Enabled, SSRF Request Filter was Disabled`)
      global.DisableSsrfRequestFilter = () => true

      axios.defaults.maxRedirects = 0
      axios.interceptors.response.use(
        (response) => response,
        (error) => {
          if ([301, 302].includes(error.response?.status)) {
            return axios({
              ...error.config,
              url: error.response.headers.location
            })
          }

          return Promise.reject(error)
        }
      )
    } else if (process.env.DISABLE_SSRF_REQUEST_FILTER === '1') {
      Logger.info(`[Server] SSRF Request Filter Disabled`)
      global.DisableSsrfRequestFilter = () => true
    } else if (process.env.SSRF_REQUEST_FILTER_WHITELIST?.length) {
      const whitelistedUrls = process.env.SSRF_REQUEST_FILTER_WHITELIST.split(',').map((url) => url.trim())
      if (whitelistedUrls.length) {
        Logger.info(`[Server] SSRF Request Filter Whitelisting: ${whitelistedUrls.join(',')}`)
        global.DisableSsrfRequestFilter = (url) => whitelistedUrls.includes(new URL(url).hostname)
      }
    }
    global.PodcastDownloadTimeout = toNumber(process.env.PODCAST_DOWNLOAD_TIMEOUT, 30000)

    // SSRF filter wrapper that also allows NAT64 addresses (RFC 6052)
    // The ssrf-req-filter package blocks NAT64 addresses (64:ff9b::/96) because
    // ipaddr.js classifies them as "rfc6052" range instead of "unicast".
    // We allow NAT64 but still validate the embedded IPv4 is not private.
    const ssrfFilterLib = require('ssrf-req-filter')
    const net = require('net')
    const ipaddr = require('ipaddr.js')
    // Check if an IPv4 address string is private/reserved
    function isPrivateIPv4(ip) {
      try {
        const addr = ipaddr.IPv4.parse(ip)
        return addr.range() !== 'unicast'
      } catch {
        return false
      }
    }
    global.getSsrfFilter = (url) => {
      const agent = ssrfFilterLib(url)
      const originalCreateConnection = agent.createConnection.bind(agent)
      agent.createConnection = function(options, callback) {
        const { host: address } = options
        // Allow NAT64 addresses (64:ff9b::/96 prefix) but validate embedded IPv4
        if (address && address.startsWith('64:ff9b::')) {
          try {
            const addr = ipaddr.parse(address)
            if (addr.kind() === 'ipv6') {
              // Extract the embedded IPv4 from the last 32 bits of the NAT64 address
              // NAT64 format: 64:ff9b::[96-bit prefix][32-bit IPv4]
              // The IPv4 is encoded as two 16-bit hex groups in the last two positions
              const parts = addr.toNormalizedString().split(':')
              if (parts.length >= 2) {
                // Last two 16-bit groups contain the 32-bit IPv4
                const high = parseInt(parts[parts.length - 2], 16)
                const low = parseInt(parts[parts.length - 1], 16)
                if (!isNaN(high) && !isNaN(low)) {
                  const ipv4 = `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`
                  if (isPrivateIPv4(ipv4)) {
                    throw new Error(`NAT64 address embeds private IPv4: ${ipv4}`)
                  }
                }
              }
            }
          } catch (e) {
            throw new Error(`Call to ${address} is blocked: ${e.message}`)
          }
          return net.createConnection({ host: options.host, port: options.port }, callback)
        }
        return originalCreateConnection(options, callback)
      }
      return agent
    }

    global.MaxFailedEpisodeChecks = toNumber(process.env.MAX_FAILED_EPISODE_CHECKS, 24)

    if (!fs.pathExistsSync(global.ConfigPath)) {
      fs.mkdirSync(global.ConfigPath)
    }
    if (!fs.pathExistsSync(global.MetadataPath)) {
      fs.mkdirSync(global.MetadataPath)
    }

    this.auth = new Auth()

    // Managers
    this.emailManager = new EmailManager()
    this.backupManager = new BackupManager()
    this.abMergeManager = new AbMergeManager()
    this.playbackSessionManager = new PlaybackSessionManager()
    this.podcastManager = new PodcastManager()
    this.audioMetadataManager = new AudioMetadataMangaer()
    this.cronManager = new CronManager(this.podcastManager, this.playbackSessionManager)
    this.apiCacheManager = new ApiCacheManager()
    this.binaryManager = new BinaryManager()

    // Routers
    this.apiRouter = new ApiRouter(this)
    this.hlsRouter = new HlsRouter(this.auth, this.playbackSessionManager)
    this.publicRouter = new PublicRouter(this.playbackSessionManager)

    Logger.logManager = new LogManager()

    this.server = null
  }

  /**
   * Middleware to check if the current request is authenticated
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   * @param {import('express').NextFunction} next
   */
  authMiddleware(req, res, next) {
    // ask passportjs if the current request is authenticated
    this.auth.isAuthenticated(req, res, next)
  }

  cancelLibraryScan(libraryId) {
    LibraryScanner.setCancelLibraryScan(libraryId)
  }

  /**
   * Initialize database, backups, logs, rss feeds, cron jobs & watcher
   * Cleanup stale/invalid data
   */
  async init() {
    Logger.info('[Server] Init v' + version)
    Logger.info('[Server] Node.js Version:', process.version)
    Logger.info('[Server] Platform:', process.platform)
    Logger.info('[Server] Arch:', process.arch)

    await this.playbackSessionManager.removeOrphanStreams()

    /**
     * Docker container ffmpeg/ffprobe binaries are included in the image.
     * Docker is currently using ffmpeg/ffprobe v6.1 instead of v5.1 so skipping the check
     * TODO: Support binary check for all sources
     */
    if (global.Source !== 'docker') {
      await this.binaryManager.init()
    }

    await Database.init(false)

    if (typeof global.RouterBasePath !== 'string') {
      throw new Error('[Server] RouterBasePath must be a string before serving requests')
    }
    Logger.info(`[Server] Serving from base path "${global.RouterBasePath || '/'}"`)

    // Create or set JWT secret in token manager
    await this.auth.tokenManager.initTokenSecret()

    await Logger.logManager.init()

    await this.cleanUserData() // Remove invalid user item progress
    await CacheManager.ensureCachePaths()
    await sweepUploadTempFiles()

    await ShareManager.init()
    await this.backupManager.init()
    await RssFeedManager.init()

    const libraries = await Database.libraryModel.getAllWithFolders()
    await this.cronManager.init(libraries)
    this.apiCacheManager.init()

    if (Database.serverSettings.scannerDisableWatcher) {
      Logger.info(`[Server] Watcher is disabled`)
      Watcher.disabled = true
    } else {
      Watcher.initWatcher(libraries)
      Watcher.on('scanFilesChanged', (pendingFileUpdates, pendingTask) => {
        LibraryScanner.scanFilesChanged(pendingFileUpdates, pendingTask)
      })
    }
  }

  /**
   * Listen for SIGINT and uncaught exceptions
   */
  initProcessEventListeners() {
    let sigintAlreadyReceived = false
    process.on('SIGINT', async () => {
      if (!sigintAlreadyReceived) {
        sigintAlreadyReceived = true
        Logger.info('SIGINT (Ctrl+C) received. Shutting down...')
        await this.stop()
        Logger.info('Server stopped. Exiting.')
      } else {
        Logger.info('SIGINT (Ctrl+C) received again. Exiting immediately.')
      }
      process.exit(0)
    })

    /**
     * @see https://nodejs.org/api/process.html#event-uncaughtexceptionmonitor
     */
    process.on('uncaughtExceptionMonitor', async (error, origin) => {
      await Logger.fatal(`[Server] Uncaught exception origin: ${origin}, error:`, util.format('%O', error))
    })
    /**
     * @see https://nodejs.org/api/process.html#event-unhandledrejection
     */
    process.on('unhandledRejection', async (reason, promise) => {
      await Logger.fatal('[Server] Unhandled rejection:', reason, '\npromise:', util.format('%O', promise))
      process.exit(1)
    })
  }

  async start() {
    Logger.info('=== Starting Server ===')

    this.initProcessEventListeners()
    await this.init()

    const app = express()

    app.use((req, res, next) => {
      if (!global.ServerSettings.allowIframe) {
        // Prevent clickjacking by disallowing iframes
        res.setHeader('Content-Security-Policy', "frame-ancestors 'self'")
      }

      // Security: Prevent referrer leakage to protect against token exposure
      // Using 'no-referrer' to completely prevent token leakage in referer headers
      res.setHeader('Referrer-Policy', 'no-referrer')

      /**
       * @temporary
       * This is necessary for the ebook & cover API endpoint in the mobile apps
       * The mobile app ereader is using fetch api in Capacitor that is currently difficult to switch to native requests
       * so we have to allow cors for specific origins to the /api/items/:id/ebook endpoint
       * The cover image is fetched with XMLHttpRequest in the mobile apps to load into a canvas and extract colors
       * @see https://ionicframework.com/docs/troubleshooting/cors
       *
       * Running in development allows cors to allow testing the mobile apps in the browser
       * or env variable ALLOW_CORS = '1'
       */
      if (global.AllowCors || Logger.isDev || req.path.match(/\/api\/items\/([a-z0-9-]{36})\/(ebook|cover)(\/[0-9]+)?/) || global.ServerSettings.allowedOrigins?.length) {
        const allowedOrigins = ['capacitor://localhost', 'http://localhost', ...(global.ServerSettings.allowedOrigins ? global.ServerSettings.allowedOrigins : [])]
        if (global.AllowCors || Logger.isDev || allowedOrigins.some((o) => o === req.get('origin'))) {
          res.header('Access-Control-Allow-Origin', req.get('origin'))
          res.header('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS')
          res.header('Access-Control-Allow-Headers', '*')
          res.header('Access-Control-Allow-Credentials', true)
          if (req.method === 'OPTIONS') {
            return res.sendStatus(200)
          }
        }
      }

      next()
    })

    // parse cookies in requests
    app.use(cookieParser())
    // enable express-session
    app.use(
      expressSession({
        secret: this.auth.tokenManager.TokenSecret,
        resave: false,
        saveUninitialized: false,
        cookie: {
          // also send the cookie if were are not on https (not every use has https)
          secure: false
        },
        store: new MemoryStore(86400000, 86400000, 1000)
      })
    )
    // init passport.js
    app.use(passport.initialize())
    // register passport in express-session
    app.use(this.auth.ifAuthNeeded(passport.session()))
    // config passport.js
    await this.auth.initPassportJs()

    const router = express.Router()

    // if RouterBasePath is set, modify all requests to include the base path
    app.use((req, res, next) => {
      const urlStartsWithRouterBasePath = req.url.startsWith(global.RouterBasePath)
      const { origin } = getRequestOrigin(req)
      const prefix = urlStartsWithRouterBasePath ? global.RouterBasePath : ''
      req.originalHostPrefix = `${origin}${prefix}`
      if (!urlStartsWithRouterBasePath) {
        req.url = `${global.RouterBasePath}${req.url}`
      }
      next()
    })
    app.use(global.RouterBasePath, router)
    app.disable('x-powered-by')

    this.server = http.createServer(app)

    // Skip body parsing for internal-api routes so Next.js receives the unread request stream
    router.use(/^(?!\/internal-api).*/, express.urlencoded({ extended: true, limit: '5mb' }), express.json({ limit: '10mb' }))

    router.use('/api', this.auth.ifAuthNeeded(this.authMiddleware.bind(this)), this.apiRouter.router)
    router.use('/hls', this.hlsRouter.router)
    router.use('/public', this.publicRouter.router)

    // Static folder
    router.use(express.static(Path.join(global.appRoot, 'static')))

    // RSS Feed temp route
    router.get('/feed/:slug', (req, res) => {
      Logger.info(`[Server] Requesting rss feed ${req.params.slug}`)
      RssFeedManager.getFeed(req, res)
    })
    router.get('/feed/:slug/cover*', (req, res) => {
      RssFeedManager.getFeedCover(req, res)
    })
    router.get('/feed/:slug/item/:episodeId/*', (req, res) => {
      Logger.debug(`[Server] Requesting rss feed episode ${req.params.slug}/${req.params.episodeId}`)
      RssFeedManager.getFeedItem(req, res)
    })

    // Auth routes
    await this.auth.initAuthRoutes(router)

    router.post('/init', (req, res) => {
      if (Database.hasRootUser) {
        Logger.error(`[Server] attempt to init server when server already has a root user`)
        return res.sendStatus(500)
      }
      this.initializeServer(req, res)
    })
    router.get('/status', (req, res) => {
      // status check for client to see if server has been initialized
      // server has been initialized if a root user exists
      const payload = {
        app: 'audiobookshelf',
        serverVersion: version,
        isInit: Database.hasRootUser,
        language: Database.serverSettings.language,
        authMethods: Database.serverSettings.authActiveAuthMethods,
        authFormData: Database.serverSettings.authFormData
      }
      if (!payload.isInit) {
        payload.ConfigPath = global.ConfigPath
        payload.MetadataPath = global.MetadataPath
      }
      res.json(payload)
    })
    router.get('/ping', (req, res) => {
      Logger.info('Received ping')
      res.json({ success: true })
    })
    router.get('/healthcheck', (req, res) => res.sendStatus(200))

    // v3 serves only the React client. REACT_CLIENT_PATH is required.
    // Next joins process.cwd() with dir. On Windows, path.join does not reset
    // when dir is an absolute drive path, so the manifest lookup becomes
    // cwd\D:\client\D:\client\.next\.... Run Next from the client directory
    // and pass a relative dir.
    const ReactClientPath = process.env.REACT_CLIENT_PATH
    if (!String(ReactClientPath || '').trim()) {
      throw new Error('REACT_CLIENT_PATH is required. Set it to a React client runtime, or in development run `npm run fetch-client`.')
    }
    const reactClientDir = Path.resolve(ReactClientPath)
    process.chdir(reactClientDir)
    // A client checkout has src/. A prebuilt runtime, such as the one fetched by
    // `npm run fetch-client`, has no sources.
    const isClientCheckout = await fs.pathExists(Path.join(reactClientDir, 'src'))
    if (isClientCheckout) {
      Logger.info(`Using React client checkout at ${reactClientDir}`)
    } else {
      let clientRelease = null
      try {
        const clientPackage = JSON.parse(await fs.readFile(Path.join(reactClientDir, 'package.json'), 'utf8'))
        if (clientPackage.version) clientRelease = `v${clientPackage.version}`
      } catch {}
      Logger.info(`Using React client ${clientRelease || '(unknown version)'} at ${reactClientDir}`)
      // In development, a fetched client goes out of date when a pull bumps the pinned release
      if (Logger.isDev && clientRelease && clientRelease !== clientReactRelease) {
        Logger.warn(`[Server] React client is release ${clientRelease}, but package.json pins ${clientReactRelease}. Run \`npm run fetch-client\` to update it.`)
      }
    }
    allowPkgWithoutInspector()
    const nextPath = Path.join(reactClientDir, 'node_modules', 'next')
    const next = require(nextPath)
    // A client checkout runs in Next dev mode for hot reload. A prebuilt runtime has no sources
    // and must run in production mode even when the server is in development.
    const nextDev = Logger.isDev && isClientCheckout
    Logger.info(`[Server] Serving React client in Next ${nextDev ? 'dev' : 'production'} mode`)
    const nextApp = next({ dev: nextDev, dir: '.' })
    const handle = nextApp.getRequestHandler()
    await nextApp.prepare()
    const nextBasePath = getPreparedNextBasePath(nextApp)
    if (nextBasePath) {
      Logger.info(`[Server] Next client basePath is "${nextBasePath}"`)
    } else {
      Logger.info(`[Server] Next client has no basePath; leaving Express-stripped URLs as-is`)
    }
    router.all('*', (req, res) => {
      // Next is configured with the same base path as this router, but Express strips the mount
      // prefix from req.url, so put it back. The bare mount path is passed through without a
      // trailing slash, which Next would otherwise redirect away from on every request.
      // Skip when Next has no basePath (older client on master).
      if (nextBasePath && req.baseUrl) {
        const queryIndex = req.url.indexOf('?')
        const pathname = queryIndex === -1 ? req.url : req.url.slice(0, queryIndex)
        const search = queryIndex === -1 ? '' : req.url.slice(queryIndex)
        req.url = `${req.baseUrl}${pathname === '/' ? '' : pathname}${search}`
      }
      handle(req, res)
    })

    const unixSocketPrefix = 'unix/'
    if (this.Host?.startsWith(unixSocketPrefix)) {
      const sockPath = this.Host.slice(unixSocketPrefix.length)
      this.server.listen(sockPath, async () => {
        await fs.chmod(sockPath, 0o666)
        Logger.info(`Listening on unix socket ${sockPath}`)
      })
    } else {
      this.server.listen(this.Port, this.Host, () => {
        if (this.Host) Logger.info(`Listening on http://${is.ipv6(this.Host) ? `[${this.Host}]` : this.Host}:${this.Port}`)
        else Logger.info(`Listening on port :${this.Port}`)
      })
    }

    // Start listening for socket connections
    SocketAuthority.initialize(this)
  }

  async initializeServer(req, res) {
    Logger.info(`[Server] Initializing new server`)
    const newRoot = req.body.newRoot
    const rootUsername = newRoot.username || 'root'
    const rootPash = newRoot.password ? await this.auth.localAuthStrategy.hashPassword(newRoot.password) : ''
    if (!rootPash) Logger.warn(`[Server] Creating root user with no password`)
    const created = await Database.createRootUser(rootUsername, rootPash)
    if (!created) {
      Logger.error(`[Server] attempt to init server when server already has a root user`)
      return res.sendStatus(500)
    }

    res.sendStatus(200)
  }

  /**
   * Remove user media progress for items that no longer exist & remove seriesHideFrom that no longer exist
   */
  async cleanUserData() {
    // Get all media progress without an associated media item
    const mediaProgressToRemove = await Database.mediaProgressModel.findAll({
      where: {
        '$podcastEpisode.id$': null,
        '$book.id$': null
      },
      attributes: ['id'],
      include: [
        {
          model: Database.bookModel,
          attributes: ['id']
        },
        {
          model: Database.podcastEpisodeModel,
          attributes: ['id']
        }
      ]
    })
    if (mediaProgressToRemove.length) {
      // Remove media progress
      const mediaProgressRemoved = await Database.mediaProgressModel.destroy({
        where: {
          id: {
            [Sequelize.Op.in]: mediaProgressToRemove.map((mp) => mp.id)
          }
        }
      })
      if (mediaProgressRemoved) {
        Logger.info(`[Server] Removed ${mediaProgressRemoved} media progress for media items that no longer exist in db`)
      }
    }

    // Remove series from hide from continue listening that no longer exist
    try {
      const users = await Database.sequelize.query(`SELECT u.id, u.username, u.extraData, json_group_array(value) AS seriesIdsToRemove FROM users u, json_each(u.extraData->"seriesHideFromContinueListening") LEFT JOIN series se ON se.id = value WHERE se.id IS NULL GROUP BY u.id;`, {
        model: Database.userModel,
        type: Sequelize.QueryTypes.SELECT
      })
      for (const user of users) {
        const extraData = JSON.parse(user.extraData)
        const existingSeriesIds = extraData.seriesHideFromContinueListening
        const seriesIdsToRemove = JSON.parse(user.dataValues.seriesIdsToRemove)
        Logger.info(`[Server] Found ${seriesIdsToRemove.length} non-existent series in seriesHideFromContinueListening for user "${user.username}" - Removing (${seriesIdsToRemove.join(',')})`)
        const newExtraData = {
          ...extraData,
          seriesHideFromContinueListening: existingSeriesIds.filter((s) => !seriesIdsToRemove.includes(s))
        }
        await user.update({ extraData: newExtraData })
      }
    } catch (error) {
      Logger.error(`[Server] Failed to cleanup users seriesHideFromContinueListening`, error)
    }
  }

  /**
   * Gracefully stop server
   * Stops watcher and socket server
   */
  async stop() {
    Logger.info('=== Stopping Server ===')
    Watcher.close()
    Logger.info('[Server] Watcher Closed')
    await SocketAuthority.close()
    Logger.info('[Server] Closing HTTP Server')
    await new Promise((resolve) => this.server.close(resolve))
    Logger.info('[Server] HTTP Server Closed')
  }
}
module.exports = Server
