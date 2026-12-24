<br />
<div align="center">
   <img alt="Audiobookshelf Banner" src="https://github.com/audiobookshelf/audiobookshelf/raw/master/images/banner.svg" width="600">

  <p align="center">
    <br />
    <a href="https://audiobookshelf.org/docs">Documentation</a>
    ·
    <a href="https://audiobookshelf.org/support">Support</a>
    ·
    <a href="https://audiobooks.dev/">Demo</a>
  </p>
</div>

## The web client lives in [audiobookshelf-client-react](https://github.com/audiobookshelf/audiobookshelf-client-react). Frontend pull requests go there.

# About

Audiobookshelf is a self-hosted audiobook and podcast server.

### Features

- Fully **open-source**, including the [android & iOS app](https://github.com/advplyr/audiobookshelf-app) _(in beta)_
- Stream all audio formats on the fly
- Search and add podcasts to download episodes w/ auto-download
- Multi-user support w/ custom permissions
- Keeps progress per user and syncs across devices
- Auto-detects library updates, no need to re-scan
- Upload books and podcasts w/ bulk upload drag and drop folders
- Backup your metadata + automated daily backups
- Progressive Web App (PWA)
- Chromecast support on the web app and android app
- Fetch metadata and cover art from several sources
- Chapter editor and chapter lookup (using [Audnexus API](https://audnex.us/))
- Merge your audio files into a single m4b
- Embed metadata and cover image into your audio files
- Basic ebook support and ereader
  - Epub, pdf, cbr, cbz
  - Send ebook to device (i.e. Kindle)
- Open RSS feeds for podcasts and audiobooks

Is there a feature you are looking for? [Suggest it](https://github.com/audiobookshelf/audiobookshelf/issues/new/choose)

Join us on [Discord](https://discord.gg/HQgCbd6E75)

### Demo

Check out the web client demo: https://audiobooks.dev/ (thanks for hosting [@Vito0912](https://github.com/Vito0912)!)

Username/password: `demo`/`demo` (user account)

### Android App (beta)

Try it out on the [Google Play Store](https://play.google.com/store/apps/details?id=com.audiobookshelf.app)

### iOS App (beta)

**Beta is currently full. Apple has a hard limit of 10k beta testers. Updates will be posted in Discord.**

Using Test Flight: https://testflight.apple.com/join/wiic7QIW **_(beta is full)_**

<br />

<img alt="Library Screenshot" src="https://github.com/audiobookshelf/audiobookshelf/raw/master/images/DemoLibrary.png" />

<br />

# Organizing your media

#### Directory structure and folder names are important to Audiobookshelf!

See [library docs](https://audiobookshelf.org/docs/category/libraries) for supported directory structures, folder naming conventions, and audio file metadata usage.

<br />

# Installation

See [install docs](https://audiobookshelf.org/docs/category/installation)

Docker image: [`ghcr.io/advplyr/audiobookshelf`](https://github.com/users/advplyr/packages/container/package/audiobookshelf)

<br />

# Reverse Proxy Set Up

#### Important! Audiobookshelf requires a websocket connection.

#### Note: Using a subfolder is supported with no additional changes but the path must be `/audiobookshelf` (this is not changeable). See [discussion](https://github.com/audiobookshelf/audiobookshelf/discussions/3535)

See [reverse proxy docs](https://audiobookshelf.org/docs/category/reverse-proxy)

<br />

# Contributing

See [contributing docs](https://audiobookshelf.org/docs/contributing/general/)

### Localization

Thank you to [Weblate](https://hosted.weblate.org/engage/audiobookshelf/) for hosting our localization infrastructure pro-bono. If you want to see Audiobookshelf in your language, please help us localize. Additional information on helping with the translations [here](https://www.audiobookshelf.org/faq#how-do-i-help-with-translations). <a href="https://hosted.weblate.org/engage/audiobookshelf/"> <img src="https://hosted.weblate.org/widget/audiobookshelf/abs-web-client/multi-auto.svg" alt="Translation status" /> </a>

<br />

# Run from source

This application is built using [NodeJs](https://nodejs.org/).

### Environment Setup

First, you will need to install [NodeJs](https://nodejs.org/) (version 24).

Next you will need to create a `dev.js` file in the project's root directory. This contains configuration information and paths unique to your development environment. For example:

```js
const Path = require('path')
module.exports.config = {
  Port: 3333,
  ConfigPath: Path.resolve('config'),
  MetadataPath: Path.resolve('metadata')
}
```

All options are optional:

| Option              | Description                                                                                | Default                                           |
| ------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------- |
| `Port`              | Port the server listens on                                                                 | `3333`                                            |
| `ConfigPath`        | Config folder (database, logs)                                                             | `config` in the current directory                 |
| `MetadataPath`      | Metadata folder (covers, cache)                                                            | `metadata` in the current directory               |
| `BackupPath`        | Backup folder                                                                              | `backups` inside `MetadataPath`                   |
| `RouterBasePath`    | Base path the server is served under                                                       | `/audiobookshelf`                                 |
| `ReactClientPath`   | Web client to serve                                                                        | `client-react`, fetched by `npm run fetch-client` |
| `AllowedDevOrigins` | Hostnames other than `localhost` allowed to reach the client's Next dev server             | None                                              |
| `FFmpegPath`        | Path to an existing `ffmpeg` binary                                                        | `ffmpeg` 5.1, downloaded on first run             |
| `FFProbePath`       | Path to an existing `ffprobe` binary                                                       | `ffprobe` 5.1, downloaded on first run            |
| `NunicodePath`      | Path to an existing nunicode SQLite extension                                              | `libnusqlite3` 1.2, downloaded on first run       |
| `SkipBinariesCheck` | Skip finding and downloading the binaries. `FFmpegPath` and `FFProbePath` must then be set | `false`                                           |

You are now ready to install the server packages and fetch the web client:

```sh
npm ci
npm run fetch-client
```

`npm run fetch-client` downloads the React client runtime pinned by `clientReactRelease` in `package.json` into `client-react`. The server will not start without a client. `npm run dev` uses `client-react` by default; set `ReactClientPath` in `dev.js` to use another one. Outside of development, set the `REACT_CLIENT_PATH` environment variable. Run `npm run fetch-client` again when `clientReactRelease` changes; the server logs a warning at startup if the fetched client is a different release.

### Development Commands

After setting up your development environment, the following commands will help you run the server and client.

To run the server, you can use the command `npm run dev`. This will compile the server and serve the client fetched by `npm run fetch-client`. Server changes are compiled and restarted automatically. By default the server runs at `localhost:3333`, though the port can be configured in `dev.js`.

To work on the web client, clone [audiobookshelf-client-react](https://github.com/audiobookshelf/audiobookshelf-client-react), install its packages, and point `ReactClientPath` in `dev.js` at the clone. `npm run dev` then serves the client with hot reload. See the client's readme for details.

If you are using VSCode, this project includes pre-defined targets. The build task (`ctrl+shift+b` or `cmd+shift+b`) fetches the client. The `Debug server` target in the debug panel (`ctrl+shift+d` or `cmd+shift+d`) runs the server.
