const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const os = require('os')
const Path = require('path')
const fs = require('fs/promises')
const { createWriteStream } = require('fs')
const { pipeline } = require('stream/promises')
const archiver = require('../../../server/libs/archiver')
const fsExtra = require('../../../server/libs/fsExtra')

const Database = require('../../../server/Database')
const SocketAuthority = require('../../../server/SocketAuthority')
const MiscController = require('../../../server/controllers/MiscController')
const FileSystemController = require('../../../server/controllers/FileSystemController')
const Logger = require('../../../server/Logger')
const uploadPath = require('../../../server/utils/uploadPath')
const fileUtils = require('../../../server/utils/fileUtils')
const { filePathToPOSIX } = fileUtils

describe('upload path collisions', () => {
  /** @type {string} */
  let root
  /** @type {import('../../../server/models/Library')} */
  let library
  /** @type {import('../../../server/models/LibraryFolder')} */
  let folder

  const uploadUser = {
    username: 'uploader',
    canUpload: true,
    canUpdate: false,
    canDelete: false,
    checkCanAccessLibrary: () => true,
    checkCanAccessLibraryItem: () => true
  }

  const updateUser = {
    username: 'updater',
    canUpload: true,
    canUpdate: true,
    canDelete: false,
    checkCanAccessLibrary: () => true,
    checkCanAccessLibraryItem: () => true
  }

  const deleteUser = {
    username: 'admin-delete',
    canUpload: true,
    canUpdate: true,
    canDelete: true,
    checkCanAccessLibrary: () => true,
    checkCanAccessLibraryItem: () => true
  }

  async function pathExists(targetPath) {
    try {
      await fs.access(targetPath)
      return true
    } catch {
      return false
    }
  }

  async function findNusqlite3Extension() {
    const ext = process.platform === 'win32' ? '.dll' : process.platform === 'darwin' ? '.dylib' : '.so'
    const candidates = [process.env.NUSQLITE3_PATH, Path.resolve(process.cwd(), `libnusqlite3${ext}`)].filter(Boolean)
    for (const candidate of candidates) {
      if (await pathExists(candidate)) return candidate
    }
    return null
  }

  function mockRes() {
    return {
      statusCode: 200,
      contentType: undefined,
      body: undefined,
      type(contentType) {
        this.contentType = contentType
        return this
      },
      status(code) {
        this.statusCode = code
        return this
      },
      send(body) {
        this.body = body
        return this
      },
      sendStatus(code) {
        this.statusCode = code
        return this
      },
      json(body) {
        this.body = body
        return this
      }
    }
  }

  /**
   * @param {string} name
   * @param {string} contents
   * @param {{ fail?: boolean, failCode?: string }} [options]
   */
  function fakeUploadFile(name, contents, options = {}) {
    const tempFilePath = Path.join(root, `tmp-${name}-${Math.random().toString(16).slice(2)}`)
    return {
      name,
      tempFilePath,
      contents,
      async mv(destination) {
        if (options.fail) {
          const error = new Error('mv failed')
          if (options.failCode) error.code = options.failCode
          throw error
        }
        await fs.writeFile(destination, contents)
        await fs.rm(tempFilePath, { force: true })
      }
    }
  }

  /**
   * @param {object} [overrides]
   */
  function uploadRequest(overrides = {}) {
    return {
      user: uploadUser,
      files: {
        0: fakeUploadFile('01.mp3', 'new-audio')
      },
      body: {
        title: 'Book B',
        author: 'Author A',
        series: '',
        library: library.id,
        folder: folder.id
      },
      ...overrides
    }
  }

  beforeEach(async () => {
    global.isWin = process.platform === 'win32'
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')
    sinon.stub(Logger, 'debug')

    root = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-upload-'))
    const folderPath = Path.join(root, 'library')
    await fs.mkdir(folderPath)

    library = await Database.libraryModel.create({ name: 'Test Library', mediaType: 'book' })
    folder = await Database.libraryFolderModel.create({ path: folderPath, libraryId: library.id })
  })

  afterEach(async () => {
    sinon.restore()
    if (root) {
      await fs.rm(root, { recursive: true, force: true })
    }
    await Database.sequelize.close()
  })

  it('writes a new item when the destination does not exist', async () => {
    const file = fakeUploadFile('01.mp3', 'new-audio')
    const req = uploadRequest({ files: { 0: file } })
    const res = mockRes()

    await MiscController.handleUpload(req, res)

    expect(res.statusCode).to.equal(200)
    const destination = Path.join(folder.path, 'Author A', 'Book B', '01.mp3')
    expect(await fs.readFile(destination, 'utf8')).to.equal('new-audio')
    expect(await pathExists(file.tempFilePath)).to.equal(false)
  })

  describe('audiobook ZIP uploads', () => {
    async function zipFile(entries, options = {}) {
      const file = fakeUploadFile('Book.ZIP', '')
      const archive = archiver('zip', options)
      const written = pipeline(archive, createWriteStream(file.tempFilePath))
      for (const [name, data] of entries) {
        if (data.symlink) archive.symlink(name, data.symlink)
        else archive.append(data, { name })
      }
      await archive.finalize()
      await written
      file.size = (await fs.stat(file.tempFilePath)).size
      return file
    }

    async function uploadZip(file, user = uploadUser, overwrite = false) {
      const req = uploadRequest({ user, files: { 0: file } })
      req.body.overwrite = overwrite
      const res = mockRes()
      await MiscController.handleUpload(req, res)
      return res
    }

    it('reports extraction progress to the uploader using only the uncompressed files being imported', async () => {
      const emit = sinon.stub(SocketAuthority, 'clientEmitter')
      const zip = await zipFile([['01.mp3', 'first'], ['02.mp3', 'second'], ['ignored.bin', 'ignored']])
      const req = uploadRequest({ user: { ...uploadUser, id: 'user-id' }, files: { 0: zip } })
      req.body.uploadId = 'this-upload'
      const res = mockRes()
      await MiscController.handleUpload(req, res)

      expect(res.statusCode).to.equal(200)
      expect(emit.firstCall.args).to.deep.equal(['user-id', 'zip_extract_progress', { uploadId: 'this-upload', loaded: 0, total: 11 }])
      expect(emit.lastCall.args).to.deep.equal(['user-id', 'zip_extract_progress', { uploadId: 'this-upload', loaded: 11, total: 11 }])
    })

    it('imports out-of-order tracks and sidecars as one book, skipping hidden and unrelated files', async () => {
      const zip = await zipFile([
        ['02-CZ-1.mp3', 'second'],
        ['01-CZ-1.MP3', 'first'],
        ['metadata/cover.jpg', 'cover'],
        ['metadata/metadata.json', '{}'],
        ['__MACOSX/01-CZ-1.MP3', 'hidden'],
        ['.hidden/extra.mp3', 'hidden'],
        ['nested.zip', 'unrelated'],
        ['extra.exe', 'unrelated']
      ])
      const res = await uploadZip(zip)
      expect(res.statusCode).to.equal(200)
      const book = Path.join(folder.path, 'Author A', 'Book B')
      expect(await fs.readdir(book)).to.have.members(['01-CZ-1.MP3', '02-CZ-1.mp3', 'cover.jpg', 'metadata.json'])
      expect(await fs.readFile(Path.join(book, '01-CZ-1.MP3'), 'utf8')).to.equal('first')
      expect(await fs.readFile(Path.join(book, '02-CZ-1.mp3'), 'utf8')).to.equal('second')
    })

    it('accepts stored ZIPs and sanitizes nested track names like loose files', async () => {
      const zip = await zipFile([['Book/01: Łódź.mp3', 'first']], { store: true })
      expect((await uploadZip(zip)).statusCode).to.equal(200)
      const track = Path.join(folder.path, 'Author A', 'Book B', '01 - Łódź.mp3')
      expect(await fs.readFile(track, 'utf8')).to.equal('first')
    })

    it('rejects duplicate paths and conflicting basenames before creating a directory', async () => {
      for (const other of ['CD1/01.mp3', 'CD2/01.MP3']) {
        const zip = await zipFile([['CD1/01.mp3', 'first'], [other, 'second']])
        const res = await uploadZip(zip)
        expect(res.statusCode).to.equal(409)
        expect(res.body.code).to.equal(uploadPath.UPLOAD_ERROR_CODE.duplicateFileName)
      }
      expect(await fs.readdir(folder.path)).to.be.empty
    })

    it('applies existing folder permissions and overwrite checks to the extracted names', async () => {
      const book = Path.join(folder.path, 'Author A', 'Book B')
      await fs.mkdir(book, { recursive: true })
      const existing = Path.join(book, '01.m4b')
      await fs.writeFile(existing, 'original')
      const zip = await zipFile([['Book/01.m4b', 'replacement']])
      expect((await uploadZip(zip)).statusCode).to.equal(403)
      expect((await uploadZip(zip, updateUser)).statusCode).to.equal(409)
      expect(await fs.readFile(existing, 'utf8')).to.equal('original')
      expect((await uploadZip(zip, deleteUser, true)).statusCode).to.equal(200)
      expect(await fs.readFile(existing, 'utf8')).to.equal('replacement')
    })

    it('rejects archives with no audio, broken ZIPs and excessive expansion', async () => {
      const zip = await zipFile([['cover.jpg', 'cover']])
      expect((await uploadZip(zip)).statusCode).to.equal(400)
      await fs.writeFile(zip.tempFilePath, 'invalid ZIP')
      expect((await uploadZip(zip)).statusCode).to.equal(400)
      const oversized = await zipFile([['01.mp3', Buffer.alloc(1024 * 1024)]])
      expect((await uploadZip(oversized)).statusCode).to.equal(413)
      expect(await fs.readdir(folder.path)).to.be.empty
    })

    it('rejects symbolic links and encrypted tracks', async () => {
      const link = await zipFile([['01.mp3', { symlink: 'track.mp3' }]])
      expect((await uploadZip(link)).statusCode).to.equal(400)
      const encrypted = await zipFile([['01.mp3', 'track']])
      const data = await fs.readFile(encrypted.tempFilePath)
      const header = data.lastIndexOf(Buffer.from('PK\x01\x02'))
      data[header + 8] |= 1 // encrypted flag
      await fs.writeFile(encrypted.tempFilePath, data)
      expect((await uploadZip(encrypted)).statusCode).to.equal(400)
      expect(await fs.readdir(folder.path)).to.be.empty
    })

    it('refuses unsafe archive paths', async () => {
      const zip = await zipFile([['ab/01.mp3', 'track']])
      // The writer normally strips parent segments. Replace the equal-length prefix in both headers.
      const data = await fs.readFile(zip.tempFilePath)
      await fs.writeFile(zip.tempFilePath, data.toString('latin1').replaceAll('ab/01.mp3', '../01.mp3'), 'latin1')
      expect((await uploadZip(zip)).statusCode).to.equal(400)
      expect(await fs.readdir(folder.path)).to.be.empty
    })

    it('leaves no partial book and preserves existing tracks when a later CRC check fails', async () => {
      const zip = await zipFile([['01.mp3', 'replacement'], ['02.mp3', 'second']])
      const data = await fs.readFile(zip.tempFilePath)
      const lastHeader = data.lastIndexOf(Buffer.from('PK\x01\x02'))
      data[lastHeader + 16] ^= 1 // CRC-32 in the central directory
      await fs.writeFile(zip.tempFilePath, data)
      expect((await uploadZip(zip)).statusCode).to.equal(400)
      expect(await fs.readdir(folder.path)).to.be.empty

      const book = Path.join(folder.path, 'Author A', 'Book B')
      await fs.mkdir(book, { recursive: true })
      const existing = Path.join(book, '01.mp3')
      await fs.writeFile(existing, 'original')
      expect((await uploadZip(zip, deleteUser, true)).statusCode).to.equal(400)
      expect(await fs.readdir(book)).to.deep.equal(['01.mp3'])
      expect(await fs.readFile(existing, 'utf8')).to.equal('original')
    })

    it('rejects mixed requests and ZIP uploads to podcast libraries', async () => {
      const zip = await zipFile([['01.mp3', 'first']])
      const req = uploadRequest({ files: { 0: zip, 1: fakeUploadFile('02.mp3', 'second') } })
      const res = mockRes()
      await MiscController.handleUpload(req, res)
      expect(res.statusCode).to.equal(400)
      await library.update({ mediaType: 'podcast' })
      expect((await uploadZip(zip)).statusCode).to.equal(400)
      expect(await fs.readdir(folder.path)).to.be.empty
    })
  })

  it('refuses overwriting an existing file by default and leaves it unchanged', async () => {
    const destinationDir = Path.join(folder.path, 'Author A', 'Book B')
    await fs.mkdir(destinationDir, { recursive: true })
    const existing = Path.join(destinationDir, '01.mp3')
    await fs.writeFile(existing, 'original')

    const res = mockRes()
    await MiscController.handleUpload(uploadRequest({ user: updateUser }), res)

    expect(res.statusCode).to.equal(409)
    expect(res.body).to.deep.equal({
      code: uploadPath.UPLOAD_ERROR_CODE.pathExists,
      error: uploadPath.UPLOAD_PATH_EXISTS_MESSAGE
    })
    expect(await fs.readFile(existing, 'utf8')).to.equal('original')
  })

  it('allows adding new files to an existing folder for users with update permission', async () => {
    const destinationDir = Path.join(folder.path, 'Author A', 'Book B')
    await fs.mkdir(destinationDir, { recursive: true })
    const existing = Path.join(destinationDir, '01.mp3')
    await fs.writeFile(existing, 'original')

    const res = mockRes()
    await MiscController.handleUpload(
      uploadRequest({
        user: updateUser,
        files: {
          0: fakeUploadFile('02.mp3', 'second-track')
        }
      }),
      res
    )

    expect(res.statusCode).to.equal(200)
    expect(await fs.readFile(existing, 'utf8')).to.equal('original')
    expect(await fs.readFile(Path.join(destinationDir, '02.mp3'), 'utf8')).to.equal('second-track')
  })

  it('refuses an upload-only user adding files to an existing folder', async () => {
    const destinationDir = Path.join(folder.path, 'Author A', 'Book B')
    await fs.mkdir(destinationDir, { recursive: true })
    const existing = Path.join(destinationDir, '01.mp3')
    await fs.writeFile(existing, 'original')

    const res = mockRes()
    await MiscController.handleUpload(
      uploadRequest({
        user: uploadUser,
        files: {
          0: fakeUploadFile('02.mp3', 'second-track')
        }
      }),
      res
    )

    expect(res.statusCode).to.equal(403)
    expect(await fs.readFile(existing, 'utf8')).to.equal('original')
    expect(await pathExists(Path.join(destinationDir, '02.mp3'))).to.equal(false)
  })

  it('refuses adding files to an existing library item the user cannot access', async () => {
    const destinationDir = Path.join(folder.path, 'Author A', 'Book B')
    await fs.mkdir(destinationDir, { recursive: true })
    const existing = Path.join(destinationDir, '01.mp3')
    await fs.writeFile(existing, 'original')

    const book = await Database.bookModel.create({
      title: 'Book B',
      tags: ['restricted'],
      explicit: false
    })
    await Database.libraryItemModel.create({
      path: filePathToPOSIX(destinationDir),
      title: 'Book B',
      mediaId: book.id,
      mediaType: 'book',
      libraryFiles: [],
      libraryId: library.id,
      libraryFolderId: folder.id
    })

    const restrictedUpdater = {
      ...updateUser,
      checkCanAccessLibraryItem: () => false
    }
    const res = mockRes()
    await MiscController.handleUpload(
      uploadRequest({
        user: restrictedUpdater,
        files: {
          0: fakeUploadFile('02.mp3', 'second-track')
        }
      }),
      res
    )

    expect(res.statusCode).to.equal(403)
    expect(await fs.readFile(existing, 'utf8')).to.equal('original')
    expect(await pathExists(Path.join(destinationDir, '02.mp3'))).to.equal(false)
  })

  it('refuses overwrite=true when the user lacks delete permission', async () => {
    const destinationDir = Path.join(folder.path, 'Author A', 'Book B')
    await fs.mkdir(destinationDir, { recursive: true })
    const existing = Path.join(destinationDir, '01.mp3')
    await fs.writeFile(existing, 'original')

    const res = mockRes()
    await MiscController.handleUpload(
      uploadRequest({
        user: updateUser,
        body: {
          title: 'Book B',
          author: 'Author A',
          series: '',
          library: library.id,
          folder: folder.id,
          overwrite: 'true'
        }
      }),
      res
    )

    expect(res.statusCode).to.equal(403)
    expect(await fs.readFile(existing, 'utf8')).to.equal('original')
  })

  it('overwrites existing files and adds new files when overwrite is true and user has delete permission', async () => {
    const destinationDir = Path.join(folder.path, 'Author A', 'Book B')
    await fs.mkdir(destinationDir, { recursive: true })
    const existing = Path.join(destinationDir, '01.mp3')
    await fs.writeFile(existing, 'original')

    const res = mockRes()
    await MiscController.handleUpload(
      uploadRequest({
        user: deleteUser,
        files: {
          0: fakeUploadFile('01.mp3', 'replaced'),
          1: fakeUploadFile('02.mp3', 'added')
        },
        body: {
          title: 'Book B',
          author: 'Author A',
          series: '',
          library: library.id,
          folder: folder.id,
          overwrite: 'true'
        }
      }),
      res
    )

    expect(res.statusCode).to.equal(200)
    expect(await fs.readFile(existing, 'utf8')).to.equal('replaced')
    expect(await fs.readFile(Path.join(destinationDir, '02.mp3'), 'utf8')).to.equal('added')
  })

  it('accepts overwrite="1" when user has delete permission', async () => {
    const destinationDir = Path.join(folder.path, 'Author A', 'Book B')
    await fs.mkdir(destinationDir, { recursive: true })
    const existing = Path.join(destinationDir, '01.mp3')
    await fs.writeFile(existing, 'original')

    const res = mockRes()
    await MiscController.handleUpload(
      uploadRequest({
        user: deleteUser,
        files: {
          0: fakeUploadFile('01.mp3', 'replaced')
        },
        body: {
          title: 'Book B',
          author: 'Author A',
          series: '',
          library: library.id,
          folder: folder.id,
          overwrite: '1'
        }
      }),
      res
    )

    expect(res.statusCode).to.equal(200)
    expect(await fs.readFile(existing, 'utf8')).to.equal('replaced')
  })

  it('treats overwrite="false" as false and refuses overwriting existing files', async () => {
    const destinationDir = Path.join(folder.path, 'Author A', 'Book B')
    await fs.mkdir(destinationDir, { recursive: true })
    const existing = Path.join(destinationDir, '01.mp3')
    await fs.writeFile(existing, 'original')

    const res = mockRes()
    await MiscController.handleUpload(
      uploadRequest({
        user: deleteUser,
        files: {
          0: fakeUploadFile('02.mp3', 'added'),
          1: fakeUploadFile('01.mp3', 'replaced')
        },
        body: {
          title: 'Book B',
          author: 'Author A',
          series: '',
          library: library.id,
          folder: folder.id,
          overwrite: 'false'
        }
      }),
      res
    )

    expect(res.statusCode).to.equal(409)
    expect(res.body).to.deep.equal({
      code: uploadPath.UPLOAD_ERROR_CODE.pathExists,
      error: uploadPath.UPLOAD_PATH_EXISTS_MESSAGE
    })
    expect(await fs.readFile(existing, 'utf8')).to.equal('original')
    expect(await pathExists(Path.join(destinationDir, '02.mp3'))).to.equal(false)
  })

  it('refuses when the destination path is an existing file even with overwrite=true', async () => {
    const authorDir = Path.join(folder.path, 'Author A')
    await fs.mkdir(authorDir, { recursive: true })
    const bookFile = Path.join(authorDir, 'Book B')
    await fs.writeFile(bookFile, 'not-a-directory')

    const res = mockRes()
    await MiscController.handleUpload(
      uploadRequest({
        user: deleteUser,
        body: {
          title: 'Book B',
          author: 'Author A',
          series: '',
          library: library.id,
          folder: folder.id,
          overwrite: true
        }
      }),
      res
    )

    expect(res.statusCode).to.equal(409)
    expect(res.body).to.deep.equal({
      code: uploadPath.UPLOAD_ERROR_CODE.pathExists,
      error: uploadPath.UPLOAD_PATH_EXISTS_MESSAGE
    })
    expect(await fs.readFile(bookFile, 'utf8')).to.equal('not-a-directory')
  })

  it('refuses when a target filename is an existing subdirectory even with overwrite=true', async () => {
    const destinationDir = Path.join(folder.path, 'Author A', 'Book B')
    const conflictingDir = Path.join(destinationDir, '01.mp3')
    await fs.mkdir(conflictingDir, { recursive: true })

    const res = mockRes()
    await MiscController.handleUpload(
      uploadRequest({
        user: deleteUser,
        body: {
          title: 'Book B',
          author: 'Author A',
          series: '',
          library: library.id,
          folder: folder.id,
          overwrite: true
        }
      }),
      res
    )

    expect(res.statusCode).to.equal(409)
    expect(res.body).to.deep.equal({
      code: uploadPath.UPLOAD_ERROR_CODE.pathExists,
      error: uploadPath.UPLOAD_PATH_EXISTS_MESSAGE
    })
    expect((await fs.lstat(conflictingDir)).isDirectory()).to.equal(true)
  })

  it('refuses a nested upload inside an existing library item even when overwrite=true and the subdirectory exists', async () => {
    const parentPath = filePathToPOSIX(Path.join(folder.path, 'Author A', 'Book B'))
    const nestedDir = Path.join(folder.path, 'Author A', 'Book B', 'Sequel')
    await fs.mkdir(nestedDir, { recursive: true })
    await Database.libraryItemModel.create({
      path: parentPath,
      title: 'Book B',
      mediaType: 'book',
      libraryFiles: [],
      libraryId: library.id,
      libraryFolderId: folder.id
    })

    const res = mockRes()
    await MiscController.handleUpload(
      uploadRequest({
        user: deleteUser,
        body: {
          title: 'Sequel',
          author: 'Author A',
          series: 'Book B',
          library: library.id,
          folder: folder.id,
          overwrite: true
        }
      }),
      res
    )

    expect(res.statusCode).to.equal(409)
    expect(res.body).to.deep.equal({
      code: uploadPath.UPLOAD_ERROR_CODE.libraryItemExists,
      libraryItemTitle: 'Book B',
      error: `${uploadPath.UPLOAD_LIBRARY_ITEM_EXISTS_PREFIX}Book B`
    })
    expect(await pathExists(Path.join(nestedDir, '01.mp3'))).to.equal(false)
  })

  it('refuses when a parent path is a file and leaves that file unchanged', async () => {
    const authorFile = Path.join(folder.path, 'Author A')
    await fs.writeFile(authorFile, 'not-a-directory')

    const res = mockRes()
    await MiscController.handleUpload(uploadRequest(), res)

    expect(res.statusCode).to.equal(409)
    expect(res.body).to.deep.equal({
      code: uploadPath.UPLOAD_ERROR_CODE.pathExists,
      error: uploadPath.UPLOAD_PATH_EXISTS_MESSAGE
    })
    expect(await fs.readFile(authorFile, 'utf8')).to.equal('not-a-directory')
    expect(await pathExists(Path.join(folder.path, 'Author A', 'Book B'))).to.equal(false)
  })

  it('does not delete an existing item when the upload check throws', async () => {
    const destinationDir = Path.join(folder.path, 'Author A', 'Book B')
    await fs.mkdir(destinationDir, { recursive: true })
    const existing = Path.join(destinationDir, '01.mp3')
    await fs.writeFile(existing, 'original')
    sinon.stub(uploadPath, 'assertUploadDestination').rejects(new Error('database unavailable'))

    const res = mockRes()
    await MiscController.handleUpload(uploadRequest(), res)

    expect(res.statusCode).to.equal(500)
    expect(await fs.readFile(existing, 'utf8')).to.equal('original')
  })

  it('does not delete an existing item when the directory appears before it is created', async () => {
    const destinationDir = Path.join(folder.path, 'Author A', 'Book B')
    await fs.mkdir(destinationDir, { recursive: true })
    const existing = Path.join(destinationDir, '01.mp3')
    await fs.writeFile(existing, 'original')
    sinon.stub(uploadPath, 'assertUploadDestination').resolves()

    const res = mockRes()
    await MiscController.handleUpload(uploadRequest(), res)

    expect(res.statusCode).to.equal(409)
    expect(res.body).to.deep.equal({
      code: uploadPath.UPLOAD_ERROR_CODE.pathExists,
      error: uploadPath.UPLOAD_PATH_EXISTS_MESSAGE
    })
    expect(await fs.readFile(existing, 'utf8')).to.equal('original')
  })

  it('refuses an upload nested inside an existing library item', async () => {
    const parentPath = filePathToPOSIX(Path.join(folder.path, 'Author A', 'Book B'))
    await Database.libraryItemModel.create({
      path: parentPath,
      title: 'Book B',
      mediaType: 'book',
      libraryFiles: [],
      libraryId: library.id,
      libraryFolderId: folder.id
    })

    const req = uploadRequest({
      body: {
        title: 'Sequel',
        author: 'Author A',
        series: 'Book B',
        library: library.id,
        folder: folder.id
      }
    })
    const res = mockRes()
    await MiscController.handleUpload(req, res)

    expect(res.statusCode).to.equal(409)
    expect(res.body).to.deep.equal({
      code: uploadPath.UPLOAD_ERROR_CODE.libraryItemExists,
      libraryItemTitle: 'Book B',
      error: `${uploadPath.UPLOAD_LIBRARY_ITEM_EXISTS_PREFIX}Book B`
    })
    expect(await pathExists(Path.join(folder.path, 'Author A', 'Book B', 'Sequel'))).to.equal(false)
  })

  it('refuses an upload nested in a library item whose name starts with two dots', async () => {
    const parentPath = filePathToPOSIX(Path.join(folder.path, '..foo'))
    await Database.libraryItemModel.create({
      path: parentPath,
      title: 'Dot Book',
      mediaType: 'book',
      libraryFiles: [],
      libraryId: library.id,
      libraryFolderId: folder.id
    })

    const res = mockRes()
    await MiscController.handleUpload(
      uploadRequest({
        body: {
          title: 'Sequel',
          author: '..foo',
          series: '',
          library: library.id,
          folder: folder.id
        }
      }),
      res
    )

    expect(res.statusCode).to.equal(409)
    expect(res.body).to.deep.equal({
      code: uploadPath.UPLOAD_ERROR_CODE.libraryItemExists,
      libraryItemTitle: 'Dot Book',
      error: `${uploadPath.UPLOAD_LIBRARY_ITEM_EXISTS_PREFIX}Dot Book`
    })
    expect(await pathExists(Path.join(folder.path, '..foo', 'Sequel'))).to.equal(false)
  })

  it('refuses an upload nested in a library item that differs only by case', async () => {
    global.isWin = true
    const parentPath = filePathToPOSIX(Path.join(folder.path, 'Author A', 'Book B'))
    await Database.libraryItemModel.create({
      path: parentPath,
      title: 'Book B',
      mediaType: 'book',
      libraryFiles: [],
      libraryId: library.id,
      libraryFolderId: folder.id
    })

    const req = uploadRequest({
      body: {
        title: 'Sequel',
        author: 'author a',
        series: 'book b',
        library: library.id,
        folder: folder.id
      }
    })
    const res = mockRes()
    await MiscController.handleUpload(req, res)

    expect(res.statusCode).to.equal(409)
    expect(res.body).to.deep.equal({
      code: uploadPath.UPLOAD_ERROR_CODE.libraryItemExists,
      libraryItemTitle: 'Book B',
      error: `${uploadPath.UPLOAD_LIBRARY_ITEM_EXISTS_PREFIX}Book B`
    })
    expect(await pathExists(Path.join(folder.path, 'author a', 'book b', 'Sequel'))).to.equal(false)

    const pathExistsRes = mockRes()
    await FileSystemController.checkPathExists(
      {
        user: uploadUser,
        body: {
          directory: Path.join('author a', 'book b', 'Sequel'),
          folderPath: folder.path
        }
      },
      pathExistsRes
    )
    expect(pathExistsRes.body).to.deep.equal({
      exists: true,
      libraryItemTitle: 'Book B'
    })
  })

  it('writes a podcast under the title and ignores author and series', async () => {
    await library.update({ mediaType: 'podcast' })
    const res = mockRes()
    await MiscController.handleUpload(
      uploadRequest({
        body: {
          title: 'Show A',
          author: 'Ignored Author',
          series: 'Ignored Series',
          library: library.id,
          folder: folder.id
        }
      }),
      res
    )

    expect(res.statusCode).to.equal(200)
    expect(await fs.readFile(Path.join(folder.path, 'Show A', '01.mp3'), 'utf8')).to.equal('new-audio')
    expect(await pathExists(Path.join(folder.path, 'Ignored Author'))).to.equal(false)
  })

  it('pathexists rejects a directory that leaves the library folder', async () => {
    const res = mockRes()
    await FileSystemController.checkPathExists(
      {
        user: uploadUser,
        body: {
          directory: '../outside',
          folderPath: folder.path
        }
      },
      res
    )

    expect(res.statusCode).to.equal(400)
    expect(await pathExists(Path.join(folder.path, '..', 'outside'))).to.equal(false)
  })

  it('matches non-ASCII parent library item paths even without libnusqlite3 loaded', async () => {
    global.isWin = true
    const parentPath = filePathToPOSIX(Path.join(folder.path, 'Émile Zola', 'Germinal'))
    await Database.libraryItemModel.create({
      path: parentPath,
      title: 'Germinal',
      mediaType: 'book',
      libraryFiles: [],
      libraryId: library.id,
      libraryFolderId: folder.id
    })

    const req = uploadRequest({
      body: {
        title: 'Sequel',
        author: 'Émile Zola',
        series: 'Germinal',
        library: library.id,
        folder: folder.id
      }
    })
    const res = mockRes()
    await MiscController.handleUpload(req, res)

    expect(res.statusCode).to.equal(409)
    expect(res.body).to.deep.equal({
      code: uploadPath.UPLOAD_ERROR_CODE.libraryItemExists,
      libraryItemTitle: 'Germinal',
      error: `${uploadPath.UPLOAD_LIBRARY_ITEM_EXISTS_PREFIX}Germinal`
    })
    expect(await pathExists(Path.join(folder.path, 'Émile Zola', 'Germinal', 'Sequel'))).to.equal(false)
  })

  it('refuses a different-case non-ASCII upload when libnusqlite3 is loaded', async function () {
    const extensionPath = await findNusqlite3Extension()
    if (!extensionPath) {
      if (process.env.CI || process.env.NUSQLITE3_PATH) {
        throw new Error('libnusqlite3 extension not found')
      }
      this.skip()
    }
    await Database.loadExtension(extensionPath)

    global.isWin = true
    const parentPath = filePathToPOSIX(Path.join(folder.path, 'Émile Zola', 'Germinal'))
    await Database.libraryItemModel.create({
      path: parentPath,
      title: 'Germinal',
      mediaType: 'book',
      libraryFiles: [],
      libraryId: library.id,
      libraryFolderId: folder.id
    })

    const req = uploadRequest({
      body: {
        title: 'Sequel',
        author: 'émile zola',
        series: 'germinal',
        library: library.id,
        folder: folder.id
      }
    })
    const res = mockRes()
    await MiscController.handleUpload(req, res)

    expect(res.statusCode).to.equal(409)
    expect(res.body).to.deep.equal({
      code: uploadPath.UPLOAD_ERROR_CODE.libraryItemExists,
      libraryItemTitle: 'Germinal',
      error: `${uploadPath.UPLOAD_LIBRARY_ITEM_EXISTS_PREFIX}Germinal`
    })
    expect(await pathExists(Path.join(folder.path, 'émile zola', 'germinal', 'Sequel'))).to.equal(false)

    const pathExistsRes = mockRes()
    await FileSystemController.checkPathExists(
      {
        user: uploadUser,
        body: {
          directory: Path.join('émile zola', 'germinal', 'Sequel'),
          folderPath: folder.path
        }
      },
      pathExistsRes
    )
    expect(pathExistsRes.body).to.deep.equal({
      exists: true,
      libraryItemTitle: 'Germinal'
    })
  })

  it('allows a different-case path when the filesystem is case-sensitive', async function () {
    // Windows and macOS compare case-insensitively. Flipping global.isWin here would also
    // switch path checks to POSIX rules, which do not apply to a Windows path.
    if (process.platform === 'win32' || process.platform === 'darwin') {
      this.skip()
    }
    const parentPath = filePathToPOSIX(Path.join(folder.path, 'Author A', 'Book B'))
    await Database.libraryItemModel.create({
      path: parentPath,
      title: 'Book B',
      mediaType: 'book',
      libraryFiles: [],
      libraryId: library.id,
      libraryFolderId: folder.id
    })

    const req = uploadRequest({
      body: {
        title: 'Sequel',
        author: 'author a',
        series: 'book b',
        library: library.id,
        folder: folder.id
      }
    })
    const res = mockRes()
    await MiscController.handleUpload(req, res)

    expect(res.statusCode).to.equal(200)
    expect(await fs.readFile(Path.join(folder.path, 'author a', 'book b', 'Sequel', '01.mp3'), 'utf8')).to.equal('new-audio')
  })

  it('refuses duplicate file names in one request', async () => {
    const req = uploadRequest({
      files: {
        0: fakeUploadFile('01.mp3', 'a'),
        1: fakeUploadFile('01.MP3', 'b')
      }
    })
    const res = mockRes()
    await MiscController.handleUpload(req, res)

    expect(res.statusCode).to.equal(409)
    expect(res.body).to.deep.equal({
      code: uploadPath.UPLOAD_ERROR_CODE.duplicateFileName,
      error: uploadPath.UPLOAD_DUPLICATE_FILENAME_MESSAGE
    })
    expect(await pathExists(Path.join(folder.path, 'Author A', 'Book B'))).to.equal(false)
  })

  it('refuses a title that sanitizes to an empty directory name', async () => {
    const res = mockRes()
    await MiscController.handleUpload(
      uploadRequest({
        body: {
          title: '...',
          author: 'NewAuthor',
          series: '',
          library: library.id,
          folder: folder.id
        }
      }),
      res
    )

    expect(res.statusCode).to.equal(400)
    expect(res.body).to.equal('Invalid upload path')
    expect(await pathExists(Path.join(folder.path, 'NewAuthor'))).to.equal(false)
  })

  it('refuses a file name that sanitizes to empty as plain text', async () => {
    const res = mockRes()
    await MiscController.handleUpload(
      uploadRequest({
        files: {
          0: fakeUploadFile('...', 'new-audio')
        }
      }),
      res
    )

    expect(res.statusCode).to.equal(400)
    expect(res.contentType).to.equal('text/plain')
    expect(res.body).to.equal('Invalid file name')
    expect(await pathExists(Path.join(folder.path, 'Author A'))).to.equal(false)
  })

  it('drops an author name that sanitizes to empty', async () => {
    const res = mockRes()
    await MiscController.handleUpload(
      uploadRequest({
        body: {
          title: 'Book B',
          author: '...',
          series: '',
          library: library.id,
          folder: folder.id
        }
      }),
      res
    )

    expect(res.statusCode).to.equal(200)
    const destination = Path.join(folder.path, 'Book B', '01.mp3')
    expect(await fs.readFile(destination, 'utf8')).to.equal('new-audio')
    expect(await pathExists(Path.join(folder.path, '...'))).to.equal(false)
  })

  it('does not let an upload-only user modify or overwrite an existing item', async () => {
    const destinationDir = Path.join(folder.path, 'Author A', 'Book B')
    await fs.mkdir(destinationDir, { recursive: true })
    await fs.writeFile(Path.join(destinationDir, '01.mp3'), 'original')

    const res = mockRes()
    await MiscController.handleUpload(uploadRequest(), res)

    expect(uploadUser.canUpdate).to.equal(false)
    expect(uploadUser.canDelete).to.equal(false)
    expect(res.statusCode).to.equal(403)
    expect(await fs.readFile(Path.join(destinationDir, '01.mp3'), 'utf8')).to.equal('original')

    const overwriteRes = mockRes()
    await MiscController.handleUpload(
      uploadRequest({
        body: {
          title: 'Book B',
          author: 'Author A',
          series: '',
          library: library.id,
          folder: folder.id,
          overwrite: true
        }
      }),
      overwriteRes
    )
    expect(overwriteRes.statusCode).to.equal(403)
    expect(await fs.readFile(Path.join(destinationDir, '01.mp3'), 'utf8')).to.equal('original')
  })

  it('keeps an existing folder and its files when adding a file fails', async () => {
    const destinationDir = Path.join(folder.path, 'Author A', 'Book B')
    await fs.mkdir(destinationDir, { recursive: true })
    const existing = Path.join(destinationDir, '01.mp3')
    await fs.writeFile(existing, 'original')

    const first = fakeUploadFile('02.mp3', 'second')
    const second = fakeUploadFile('03.mp3', 'third', { fail: true })
    await fs.writeFile(second.tempFilePath, 'third')

    const res = mockRes()
    await MiscController.handleUpload(
      uploadRequest({
        user: updateUser,
        files: { 0: first, 1: second }
      }),
      res
    )

    expect(res.statusCode).to.equal(500)
    expect(await pathExists(destinationDir)).to.equal(true)
    expect(await fs.readFile(existing, 'utf8')).to.equal('original')
    expect(await pathExists(Path.join(destinationDir, '02.mp3'))).to.equal(false)
    expect(await pathExists(Path.join(destinationDir, '03.mp3'))).to.equal(false)
  })

  it('removes only newly created files when a later overwrite move fails', async () => {
    const destinationDir = Path.join(folder.path, 'Author A', 'Book B')
    await fs.mkdir(destinationDir, { recursive: true })
    const existing = Path.join(destinationDir, '01.mp3')
    await fs.writeFile(existing, 'original')

    const added = fakeUploadFile('02.mp3', 'added')
    const failingOverwrite = fakeUploadFile('01.mp3', 'replaced', { fail: true })

    const res = mockRes()
    await MiscController.handleUpload(
      uploadRequest({
        user: deleteUser,
        files: { 0: added, 1: failingOverwrite },
        body: {
          title: 'Book B',
          author: 'Author A',
          series: '',
          library: library.id,
          folder: folder.id,
          overwrite: true
        }
      }),
      res
    )

    expect(res.statusCode).to.equal(500)
    expect(await pathExists(destinationDir)).to.equal(true)
    expect(await fs.readFile(existing, 'utf8')).to.equal('original')
    expect(await pathExists(Path.join(destinationDir, '02.mp3'))).to.equal(false)
  })

  it('refuses with 409 and rolls back earlier new files if a file appears concurrently during upload', async () => {
    const destinationDir = Path.join(folder.path, 'Author A', 'Book B')
    await fs.mkdir(destinationDir, { recursive: true })
    const existing = Path.join(destinationDir, '01.mp3')
    await fs.writeFile(existing, 'original')
    const racedFile = Path.join(destinationDir, '03.mp3')
    await fs.writeFile(racedFile, 'concurrent')

    sinon.stub(uploadPath, 'assertUploadDestination').resolves({ directoryExists: true, existingFiles: new Set() })

    const res = mockRes()
    await MiscController.handleUpload(
      uploadRequest({
        user: updateUser,
        files: {
          0: fakeUploadFile('02.mp3', 'added'),
          1: fakeUploadFile('03.mp3', 'conflict')
        }
      }),
      res
    )

    expect(res.statusCode).to.equal(409)
    expect(res.body).to.deep.equal({
      code: uploadPath.UPLOAD_ERROR_CODE.pathExists,
      error: uploadPath.UPLOAD_PATH_EXISTS_MESSAGE
    })
    expect(await fs.readFile(existing, 'utf8')).to.equal('original')
    expect(await fs.readFile(racedFile, 'utf8')).to.equal('concurrent')
    expect(await pathExists(Path.join(destinationDir, '02.mp3'))).to.equal(false)
  })

  it('answers 403 when adding a file to an existing folder is denied and leaves existing files intact', async () => {
    const destinationDir = Path.join(folder.path, 'Author A', 'Book B')
    await fs.mkdir(destinationDir, { recursive: true })
    const existing = Path.join(destinationDir, '01.mp3')
    await fs.writeFile(existing, 'original')

    const file = fakeUploadFile('02.mp3', 'second', { fail: true, failCode: 'EACCES' })
    const res = mockRes()
    await MiscController.handleUpload(
      uploadRequest({
        user: updateUser,
        files: { 0: file }
      }),
      res
    )

    expect(res.statusCode).to.equal(403)
    expect(res.body).to.deep.equal({
      code: uploadPath.UPLOAD_ERROR_CODE.folderNotWritable,
      error: uploadPath.UPLOAD_FOLDER_NOT_WRITABLE_MESSAGE
    })
    expect(await fs.readFile(existing, 'utf8')).to.equal('original')
    expect(await pathExists(Path.join(destinationDir, '02.mp3'))).to.equal(false)
  })

  it('removes partial files when a move fails and does not answer 200', async () => {
    const first = fakeUploadFile('01.mp3', 'first')
    const second = fakeUploadFile('02.mp3', 'second', { fail: true })
    await fs.writeFile(second.tempFilePath, 'second')

    const res = mockRes()
    await MiscController.handleUpload(
      uploadRequest({
        files: { 0: first, 1: second }
      }),
      res
    )

    expect(res.statusCode).to.equal(500)
    const outputDirectory = Path.join(folder.path, 'Author A', 'Book B')
    expect(await pathExists(outputDirectory)).to.equal(false)
    expect(await pathExists(Path.join(folder.path, 'Author A'))).to.equal(false)
    expect(await pathExists(second.tempFilePath)).to.equal(true)
  })

  it('keeps a pre-existing empty parent when a move fails', async () => {
    const authorDir = Path.join(folder.path, 'Author A')
    await fs.mkdir(authorDir)
    const file = fakeUploadFile('01.mp3', 'new-audio', { fail: true })
    await fs.writeFile(file.tempFilePath, 'new-audio')

    const res = mockRes()
    await MiscController.handleUpload(uploadRequest({ files: { 0: file } }), res)

    expect(res.statusCode).to.equal(500)
    expect(await pathExists(authorDir)).to.equal(true)
    expect(await pathExists(Path.join(authorDir, 'Book B'))).to.equal(false)
  })

  it('keeps a pre-existing empty directory when the upload check throws', async () => {
    const authorDir = Path.join(folder.path, 'Author A')
    await fs.mkdir(authorDir)
    sinon.stub(uploadPath, 'assertUploadDestination').rejects(new Error('database unavailable'))

    const res = mockRes()
    await MiscController.handleUpload(uploadRequest(), res)

    expect(res.statusCode).to.equal(500)
    expect(await pathExists(authorDir)).to.equal(true)
  })

  it('keeps the library folder when its path has a trailing separator and a move fails', async () => {
    const folderWithSeparator = folder.path.endsWith(Path.sep) ? folder.path : folder.path + Path.sep
    await folder.update({ path: folderWithSeparator })

    const first = fakeUploadFile('01.mp3', 'first')
    const second = fakeUploadFile('02.mp3', 'second', { fail: true })
    await fs.writeFile(second.tempFilePath, 'second')

    const res = mockRes()
    await MiscController.handleUpload(
      uploadRequest({
        files: { 0: first, 1: second }
      }),
      res
    )

    expect(res.statusCode).to.equal(500)
    expect(await pathExists(folderWithSeparator)).to.equal(true)
    expect(await pathExists(Path.join(folderWithSeparator, 'Author A'))).to.equal(false)
    expect(await pathExists(second.tempFilePath)).to.equal(true)
  })

  it('keeps a pre-existing empty parent when the library folder path has a trailing separator', async () => {
    const folderWithSeparator = folder.path.endsWith(Path.sep) ? folder.path : folder.path + Path.sep
    await folder.update({ path: folderWithSeparator })
    const authorDir = Path.join(folderWithSeparator, 'Author A')
    await fs.mkdir(authorDir)
    const file = fakeUploadFile('01.mp3', 'new-audio', { fail: true })

    const res = mockRes()
    await MiscController.handleUpload(uploadRequest({ files: { 0: file } }), res)

    expect(res.statusCode).to.equal(500)
    expect(await pathExists(folderWithSeparator)).to.equal(true)
    expect(await pathExists(authorDir)).to.equal(true)
    expect(await pathExists(Path.join(authorDir, 'Book B'))).to.equal(false)
  })

  it('answers 403 when the library folder is not writable', async () => {
    const mkdirError = new Error('permission denied')
    mkdirError.code = 'EACCES'
    sinon.stub(fsExtra, 'mkdir').rejects(mkdirError)
    const res = mockRes()

    await MiscController.handleUpload(uploadRequest(), res)

    expect(res.statusCode).to.equal(403)
    expect(res.body).to.deep.equal({
      code: uploadPath.UPLOAD_ERROR_CODE.folderNotWritable,
      error: uploadPath.UPLOAD_FOLDER_NOT_WRITABLE_MESSAGE
    })
    expect(await pathExists(Path.join(folder.path, 'Author A'))).to.equal(false)
  })

  it('answers 403 when a move is denied and removes the new directory', async () => {
    const file = fakeUploadFile('01.mp3', 'new-audio', { fail: true, failCode: 'EPERM' })
    await fs.writeFile(file.tempFilePath, 'new-audio')
    const res = mockRes()

    await MiscController.handleUpload(uploadRequest({ files: { 0: file } }), res)

    expect(res.statusCode).to.equal(403)
    expect(res.body).to.deep.equal({
      code: uploadPath.UPLOAD_ERROR_CODE.folderNotWritable,
      error: uploadPath.UPLOAD_FOLDER_NOT_WRITABLE_MESSAGE
    })
    expect(await pathExists(Path.join(folder.path, 'Author A', 'Book B'))).to.equal(false)
    expect(await pathExists(folder.path)).to.equal(true)
    expect(await pathExists(file.tempFilePath)).to.equal(true)
  })

  it('pathexists reports a library item that already uses a parent directory', async () => {
    const parentPath = filePathToPOSIX(Path.join(folder.path, 'Author A', 'Book B'))
    await Database.libraryItemModel.create({
      path: parentPath,
      title: 'Book B',
      mediaType: 'book',
      libraryFiles: [],
      libraryId: library.id,
      libraryFolderId: folder.id
    })

    const res = mockRes()
    await FileSystemController.checkPathExists(
      {
        user: uploadUser,
        body: {
          directory: Path.join('Author A', 'Book B', 'Sequel'),
          folderPath: folder.path
        }
      },
      res
    )

    expect(res.body).to.deep.equal({
      exists: true,
      libraryItemTitle: 'Book B'
    })

    const slashRes = mockRes()
    await FileSystemController.checkPathExists(
      {
        user: uploadUser,
        body: {
          directory: 'Author A/Book B/Sequel',
          folderPath: folder.path
        }
      },
      slashRes
    )
    expect(slashRes.body).to.deep.equal({
      exists: true,
      libraryItemTitle: 'Book B'
    })
  })

  it('answers 500 when pathexists fails unexpectedly', async () => {
    sinon.stub(Database.libraryItemModel, 'findOne').rejects(new Error('database unavailable'))

    const res = mockRes()
    await FileSystemController.checkPathExists(
      {
        user: uploadUser,
        body: {
          directory: Path.join('Author A', 'Book B', 'Sequel'),
          folderPath: folder.path
        }
      },
      res
    )

    expect(res.statusCode).to.equal(500)
  })

  it('answers 400 when a file field is an empty list', async () => {
    const res = mockRes()
    await MiscController.handleUpload(uploadRequest({ files: { 0: [] } }), res)

    expect(res.statusCode).to.equal(400)
  })

  it('answers 500 when the library lookup fails', async () => {
    sinon.stub(Database.libraryModel, 'findByIdWithFolders').rejects(new Error('database unavailable'))

    const res = mockRes()
    await MiscController.handleUpload(uploadRequest(), res)

    expect(res.statusCode).to.equal(500)
  })

  it('answers 500 when the pathexists folder lookup fails', async () => {
    sinon.stub(Database.libraryFolderModel, 'findOne').rejects(new Error('database unavailable'))

    const res = mockRes()
    await FileSystemController.checkPathExists(
      {
        user: uploadUser,
        body: {
          directory: Path.join('Author A', 'Book B'),
          folderPath: folder.path
        }
      },
      res
    )

    expect(res.statusCode).to.equal(500)
  })
})
