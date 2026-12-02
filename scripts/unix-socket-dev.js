/**
 * Start the Audiobookshelf server listening only on a Unix domain socket,
 * optionally bridged to a local TCP port for manual browser testing.
 *
 * Prerequisites:
 *   1. Linux, macOS, or WSL (Unix domain sockets are not supported on native Windows).
 *   2. Node.js 24+.
 *   3. If invoking this script directly with `node`, compile the server first
 *      (`npm run build:server` -> `dist-server/index.js`) or pass `--bin <path>`.
 *      (`npm run start-unix` runs `build:server` automatically.)
 *   4. A built, writable React client runtime directory containing `.next/BUILD_ID`
 *      and `node_modules/next/package.json` — e.g.:
 *        - `pnpm build && pnpm assemble-runtime` in `audiobookshelf-client-react`
 *          (writes `dist/client-react`; on WSL, copy to `/tmp/` for speed and to
 *          avoid mutating `dist/` when Next rewrites the base-path placeholder), or
 *        - `node scripts/fetch-client-react-runtime.js --out /tmp/client-react`.
 *
 * Usage:
 *   npm run start-unix -- [options]
 *   node scripts/unix-socket-dev.js [options]
 *
 * Options:
 *   --react-client <path>  Path to React client (or REACT_CLIENT_PATH env)
 *   --bin <path>           Packaged server binary (default: node dist-server/index.js)
 *   --port <number>        Local TCP bridge port (default: 18080)
 *   --socket <path>        Unix socket path (default: temp dir abs-<pid>.sock)
 *   --data-dir <path>      Config/metadata dir (default: temp dir, kept if provided)
 *   --check                Verify /healthcheck and /login over the socket, then exit
 */
const fs = require('fs')
const http = require('http')
const net = require('net')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const ROOT_DIR = path.resolve(__dirname, '..')

function parseArgs(argv) {
  const opts = {
    reactClient: process.env.REACT_CLIENT_PATH || '',
    bin: '',
    port: 18080,
    socket: '',
    dataDir: '',
    check: false
  }
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--check') {
      opts.check = true
    } else if (arg === '--react-client' && argv[i + 1]) {
      opts.reactClient = argv[++i]
    } else if (arg === '--bin' && argv[i + 1]) {
      opts.bin = argv[++i]
    } else if (arg === '--port' && argv[i + 1]) {
      opts.port = Number(argv[++i])
    } else if (arg === '--socket' && argv[i + 1]) {
      opts.socket = argv[++i]
    } else if (arg === '--data-dir' && argv[i + 1]) {
      opts.dataDir = argv[++i]
    } else {
      console.error(`Unknown or incomplete argument: ${arg}`)
      process.exit(1)
    }
  }
  if (!Number.isInteger(opts.port) || opts.port <= 0) {
    console.error(`Invalid --port: ${opts.port}`)
    process.exit(1)
  }
  return opts
}

function requestOverSocket(socketPath, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: reqPath, method: 'GET' }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.setTimeout(10000, () => req.destroy(new Error(`Timeout requesting ${reqPath}`)))
    req.on('error', reject)
    req.end()
  })
}

async function waitForHealthcheck(socketPath, child, routerBasePath) {
  const healthPath = `${routerBasePath}/healthcheck`
  for (let i = 0; i < 60; i++) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited early with code ${child.exitCode}`)
    }
    try {
      const res = await requestOverSocket(socketPath, healthPath)
      if (res.status === 200) return
    } catch {
      // Server still starting
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error(`Timed out waiting for ${healthPath} on ${socketPath}`)
}

function startTcpTunnel(socketPath, port) {
  return new Promise((resolve, reject) => {
    const tunnel = net.createServer((client) => {
      const upstream = net.connect(socketPath)
      client.pipe(upstream)
      upstream.pipe(client)
      client.on('error', () => upstream.destroy())
      upstream.on('error', () => client.destroy())
    })
    tunnel.on('error', reject)
    tunnel.listen(port, '127.0.0.1', () => resolve(tunnel))
  })
}

async function main() {
  if (process.platform === 'win32') {
    console.error('Unix socket server mode requires Linux/macOS (or WSL).')
    process.exit(1)
  }

  const opts = parseArgs(process.argv)
  const reactClient = opts.reactClient ? path.resolve(opts.reactClient) : path.resolve(ROOT_DIR, '..', 'audiobookshelf-client-react')
  if (!fs.existsSync(path.join(reactClient, 'node_modules', 'next', 'package.json'))) {
    console.error(`React client not found at ${reactClient}. Pass --react-client <path> or set REACT_CLIENT_PATH.`)
    process.exit(1)
  }

  const ownedTempDir = !opts.dataDir ? fs.mkdtempSync(path.join(os.tmpdir(), 'abs-unix-')) : null
  const dataDir = ownedTempDir || path.resolve(opts.dataDir)
  const configPath = path.join(dataDir, 'config')
  const metadataPath = path.join(dataDir, 'metadata')
  fs.mkdirSync(configPath, { recursive: true })
  fs.mkdirSync(metadataPath, { recursive: true })

  const socketPath = path.resolve(opts.socket || path.join(ownedTempDir || os.tmpdir(), `abs-${process.pid}.sock`))
  fs.mkdirSync(path.dirname(socketPath), { recursive: true })
  try {
    fs.unlinkSync(socketPath)
  } catch {
    // No stale socket
  }

  const routerBasePath = (process.env.ROUTER_BASE_PATH ?? '/audiobookshelf').replace(/\/+$/, '')
  const env = { ...process.env }
  delete env.PORT
  env.HOST = `unix/${socketPath}`
  env.REACT_CLIENT_PATH = reactClient
  env.CONFIG_PATH = configPath
  env.METADATA_PATH = metadataPath
  env.ROUTER_BASE_PATH = routerBasePath

  const cmd = opts.bin ? path.resolve(opts.bin) : process.execPath
  const cmdArgs = opts.bin ? [] : [path.join(ROOT_DIR, 'dist-server', 'index.js')]
  if (!opts.bin && !fs.existsSync(cmdArgs[0])) {
    console.error(`Missing ${cmdArgs[0]}. Run \`npm run build:server\` first or pass --bin <binary>.`)
    process.exit(1)
  }

  console.log(`Starting server on unix/${socketPath}`)
  const child = spawn(cmd, cmdArgs, { cwd: ROOT_DIR, env, stdio: 'inherit' })
  let tunnel = null

  const cleanup = () => {
    if (tunnel) tunnel.close()
    if (child.exitCode === null) child.kill('SIGTERM')
    try {
      fs.unlinkSync(socketPath)
    } catch {
      // ignore
    }
    if (ownedTempDir) {
      fs.rmSync(ownedTempDir, { recursive: true, force: true })
    }
  }

  process.on('SIGINT', () => {
    cleanup()
    process.exit(0)
  })
  process.on('SIGTERM', () => {
    cleanup()
    process.exit(0)
  })

  try {
    await waitForHealthcheck(socketPath, child, routerBasePath)
    console.log(`Server ready on unix socket ${socketPath}`)

    if (opts.check) {
      const loginPath = `${routerBasePath}/login`
      const loginRes = await requestOverSocket(socketPath, loginPath)
      if (loginRes.status !== 200 || !/<html/i.test(loginRes.body)) {
        throw new Error(`Expected 200 HTML from ${loginPath}, got ${loginRes.status}`)
      }
      console.log(`Unix socket check passed (${loginPath} -> HTTP ${loginRes.status})`)
      cleanup()
      return
    }

    tunnel = await startTcpTunnel(socketPath, opts.port)
    console.log(`TCP bridge listening: http://127.0.0.1:${opts.port}${routerBasePath}`)
    console.log('Press Ctrl+C to stop.')

    await new Promise((resolve) => child.on('exit', resolve))
  } finally {
    cleanup()
  }
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : String(error))
  process.exit(1)
})
