const chai = require('chai')
const expect = chai.expect
const sinon = require('sinon')
const fileUtils = require('../../../server/utils/fileUtils')
const fs = require('fs')
const Logger = require('../../../server/Logger')

describe('fileUtils', () => {
  it('shouldIgnoreFile', () => {
    global.isWin = process.platform === 'win32'

    const testCases = [
      { path: 'test.txt', expected: null },
      { path: 'folder/test.mp3', expected: null },
      { path: 'normal/path/file.m4b', expected: null },
      { path: 'test.txt.part', expected: '.part file' },
      { path: 'test.txt.tmp', expected: '.tmp file' },
      { path: 'test.txt.crdownload', expected: '.crdownload file' },
      { path: 'test.txt.download', expected: '.download file' },
      { path: 'test.txt.bak', expected: '.bak file' },
      { path: 'test.txt.old', expected: '.old file' },
      { path: 'test.txt.temp', expected: '.temp file' },
      { path: 'test.txt.tempfile', expected: '.tempfile file' },
      { path: 'test.txt.tempfile~', expected: '.tempfile~ file' },
      { path: '.gitignore', expected: 'dotfile' },
      { path: 'folder/.hidden', expected: 'dotfile' },
      { path: '.git/config', expected: 'dotpath' },
      { path: 'path/.hidden/file.txt', expected: 'dotpath' },
      { path: '@eaDir', expected: '@eaDir directory' },
      { path: 'folder/@eaDir', expected: '@eaDir directory' },
      { path: 'path/@eaDir/file.txt', expected: '@eaDir directory' },
      { path: '.hidden/test.tmp', expected: 'dotpath' },
      { path: '@eaDir/test.part', expected: '@eaDir directory' }
    ]

    testCases.forEach(({ path, expected }) => {
      const result = fileUtils.shouldIgnoreFile(path)
      expect(result).to.equal(expected)
    })
  })

  describe('recurseFiles', () => {
    let readdirStub, realpathStub, statStub, mockDirContents, mockStats, mockSymlinks

    beforeEach(() => {
      global.isWin = process.platform === 'win32'

      // Mock file structure with normalized paths
      mockDirContents = new Map([
        ['/test', ['file1.mp3', 'subfolder', 'ignoreme', 'ignoremenot.mp3', 'temp.mp3.tmp']],
        ['/test/subfolder', ['file2.m4b']],
        ['/test/ignoreme', ['.ignore', 'ignored.mp3']]
      ])

      mockStats = new Map([
        ['/test/file1.mp3', { isDirectory: () => false, size: 1024, mtimeMs: Date.now(), ino: '1' }],
        ['/test/subfolder', { isDirectory: () => true, size: 0, mtimeMs: Date.now(), ino: '2' }],
        ['/test/subfolder/file2.m4b', { isDirectory: () => false, size: 1024, mtimeMs: Date.now(), ino: '3' }],
        ['/test/ignoreme', { isDirectory: () => true, size: 0, mtimeMs: Date.now(), ino: '4' }],
        ['/test/ignoreme/.ignore', { isDirectory: () => false, size: 0, mtimeMs: Date.now(), ino: '5' }],
        ['/test/ignoreme/ignored.mp3', { isDirectory: () => false, size: 1024, mtimeMs: Date.now(), ino: '6' }],
        ['/test/ignoremenot.mp3', { isDirectory: () => false, size: 1024, mtimeMs: Date.now(), ino: '7' }],
        ['/test/temp.mp3.tmp', { isDirectory: () => false, size: 1024, mtimeMs: Date.now(), ino: '8' }]
      ])

      mockSymlinks = new Map()

      // Stub fs.readdir
      readdirStub = sinon.stub(fs, 'readdir')
      readdirStub.callsFake((path, options, callback) => {
        if (!options?.withFileTypes) return callback(new Error('readdir called without withFileTypes'))
        const contents = mockDirContents.get(path)
        if (contents) {
          const dirents = contents.map((name) => {
            const fullPath = `${path}/${name}`
            const isLink = mockSymlinks.has(fullPath)
            return { name, isDirectory: () => !isLink && !!mockStats.get(fullPath)?.isDirectory(), isSymbolicLink: () => isLink }
          })
          callback(null, dirents)
        } else {
          callback(new Error(`ENOENT: no such file or directory, scandir '${path}'`))
        }
      })

      // Stub fs.realpath
      realpathStub = sinon.stub(fs, 'realpath')
      realpathStub.callsFake((path, callback) => {
        // Return normalized path
        const normalizedPath = fileUtils.filePathToPOSIX(path).replace(/\/$/, '')
        callback(null, mockSymlinks.get(normalizedPath) || normalizedPath)
      })

      // Stub fs.stat
      statStub = sinon.stub(fs, 'stat')
      statStub.callsFake((path, callback) => {
        let normalizedPath = fileUtils.filePathToPOSIX(path).replace(/\/$/, '')
        normalizedPath = mockSymlinks.get(normalizedPath) || normalizedPath
        const stats = mockStats.get(normalizedPath)
        if (stats) {
          callback(null, stats)
        } else {
          callback(new Error(`ENOENT: no such file or directory, stat '${normalizedPath}'`))
        }
      })

      // Stub Logger
      sinon.stub(Logger, 'debug')
      sinon.stub(Logger, 'error')
    })

    afterEach(() => {
      sinon.restore()
    })

    it('should return filtered file list', async () => {
      const files = await fileUtils.recurseFiles('/test')
      expect(files).to.be.an('array')
      expect(files).to.have.lengthOf(3)

      expect(files[0]).to.deep.equal({
        name: 'file1.mp3',
        path: 'file1.mp3',
        reldirpath: '',
        fullpath: '/test/file1.mp3',
        extension: '.mp3',
        deep: 0
      })

      expect(files[1]).to.deep.equal({
        name: 'ignoremenot.mp3',
        path: 'ignoremenot.mp3',
        reldirpath: '',
        fullpath: '/test/ignoremenot.mp3',
        extension: '.mp3',
        deep: 0
      })

      expect(files[2]).to.deep.equal({
        name: 'file2.m4b',
        path: 'subfolder/file2.m4b',
        reldirpath: 'subfolder',
        fullpath: '/test/subfolder/file2.m4b',
        extension: '.m4b',
        deep: 1
      })
    })

    it('reads every directory once and stats every other entry once', async () => {
      await fileUtils.recurseFiles('/test')
      expect(readdirStub.callCount).to.equal(3)
      expect(statStub.callCount).to.equal(6)
      expect(realpathStub.callCount).to.equal(1)
    })

    it('drops a listed file that cannot be statted and logs it', async () => {
      mockDirContents.get('/test').push('locked.mp3')

      const files = await fileUtils.recurseFiles('/test')
      expect(files.map((f) => f.name)).to.not.include('locked.mp3')
      expect(Logger.error.calledOnce).to.be.true
    })

    it('lists subdirectories in reverse readdir order within the same depth', async () => {
      mockDirContents.set('/test', ['a', 'b'])
      mockDirContents.set('/test/a', ['a.mp3'])
      mockDirContents.set('/test/b', ['b.mp3'])
      mockStats.set('/test/a', { isDirectory: () => true })
      mockStats.set('/test/b', { isDirectory: () => true })
      mockStats.set('/test/a/a.mp3', { isDirectory: () => false })
      mockStats.set('/test/b/b.mp3', { isDirectory: () => false })

      const files = await fileUtils.recurseFiles('/test')
      expect(files.map((f) => f.path)).to.deep.equal(['b/b.mp3', 'a/a.mp3'])
    })

    it('follows a symlink to a directory and lists it under its real path', async () => {
      mockDirContents.get('/test').push('linked')
      mockSymlinks.set('/test/linked', '/test/subfolder')

      const files = await fileUtils.recurseFiles('/test')
      expect(files.map((f) => f.fullpath)).to.include('/test/subfolder/file2.m4b')
      expect(files.filter((f) => f.name === 'file2.m4b')).to.have.lengthOf(2)
    })

    it('drops a broken symlink and logs it', async () => {
      mockDirContents.get('/test').push('broken.mp3')
      mockSymlinks.set('/test/broken.mp3', '/nowhere/broken.mp3')

      const files = await fileUtils.recurseFiles('/test')
      expect(files.map((f) => f.name)).to.not.include('broken.mp3')
      expect(Logger.error.calledOnce).to.be.true
    })

    it('skips a subdirectory that cannot be read', async () => {
      mockDirContents.delete('/test/subfolder')

      const files = await fileUtils.recurseFiles('/test')
      expect(files.map((f) => f.name)).to.deep.equal(['file1.mp3', 'ignoremenot.mp3'])
    })

    it('returns an empty list when the root cannot be read', async () => {
      const files = await fileUtils.recurseFiles('/missing')
      expect(files).to.deep.equal([])
      expect(Logger.error.calledOnce).to.be.true
    })
  })

  describe('isSameOrSubPath and isStrictSubPath', () => {
    let prevIsWin

    beforeEach(() => {
      prevIsWin = global.isWin
    })

    afterEach(() => {
      global.isWin = prevIsWin
    })

    it('identifies POSIX same paths, subpaths, and paths outside the parent', () => {
      global.isWin = false

      expect(fileUtils.isSameOrSubPath('/a/b', '/a/b')).to.equal(true)
      expect(fileUtils.isSameOrSubPath('/a/b/', '/a/b')).to.equal(true)
      expect(fileUtils.isSameOrSubPath('/a/b', '/a/b/')).to.equal(true)
      expect(fileUtils.isSameOrSubPath('/a/b', '/a/b/c')).to.equal(true)
      expect(fileUtils.isSameOrSubPath('/a/b', '/a/b/..foo')).to.equal(true)

      expect(fileUtils.isSameOrSubPath('/a/b', '/a/bc')).to.equal(false)
      expect(fileUtils.isSameOrSubPath('/a/b', '/a')).to.equal(false)
      expect(fileUtils.isSameOrSubPath('/a/b', '/a/b/../c')).to.equal(false)

      expect(fileUtils.isStrictSubPath('/a/b', '/a/b')).to.equal(false)
      expect(fileUtils.isStrictSubPath('/a/b/', '/a/b')).to.equal(false)
      expect(fileUtils.isStrictSubPath('/a/b', '/a/b/')).to.equal(false)
      expect(fileUtils.isStrictSubPath('/a/b', '/a/b/c')).to.equal(true)
      expect(fileUtils.isStrictSubPath('/a/b', '/a/b/..foo')).to.equal(true)
      expect(fileUtils.isStrictSubPath('/a/b', '/a/bc')).to.equal(false)
    })

    it('matches standard and Windows namespaced drive and UNC paths', () => {
      global.isWin = true

      expect(fileUtils.isSameOrSubPath('C:\\lib\\Author', '\\\\?\\C:\\lib\\Author')).to.equal(true)
      expect(fileUtils.isSameOrSubPath('\\\\?\\C:\\lib\\Author', 'C:\\lib\\Author\\Book')).to.equal(true)
      expect(fileUtils.isSameOrSubPath('C:/lib', '\\\\?\\C:\\lib\\Author')).to.equal(true)
      expect(fileUtils.isSameOrSubPath('C:\\lib', 'C:\\lib\\..foo')).to.equal(true)
      expect(fileUtils.isSameOrSubPath('\\\\server\\share\\lib', '\\\\?\\UNC\\server\\share\\lib\\Author')).to.equal(true)
      expect(fileUtils.isSameOrSubPath('\\\\server/share/lib', '\\\\?\\UNC\\server\\share\\lib\\Author')).to.equal(true)
      expect(fileUtils.isSameOrSubPath('\\\\?\\UNC\\server\\share\\lib', '\\\\server\\share\\lib\\Author')).to.equal(true)
      expect(fileUtils.isSameOrSubPath('\\\\?\\Volume{1234}\\lib', '\\\\?\\Volume{1234}\\lib\\Author')).to.equal(true)

      expect(fileUtils.isSameOrSubPath('C:\\lib', '\\\\?\\D:\\lib\\Author')).to.equal(false)
      expect(fileUtils.isSameOrSubPath('C:\\lib', 'C:\\lib2\\Author')).to.equal(false)
      expect(fileUtils.isSameOrSubPath('\\\\server\\share\\lib', '\\\\other\\share\\lib\\Author')).to.equal(false)
      expect(fileUtils.isSameOrSubPath('\\\\?\\UNC\\server\\share\\lib', '\\\\other\\share\\lib\\Author')).to.equal(false)
      expect(fileUtils.isSameOrSubPath('\\\\?\\C:\\lib', '\\\\?\\UNC\\server\\share\\lib')).to.equal(false)

      expect(fileUtils.isStrictSubPath('\\\\?\\C:\\lib\\Author', 'C:\\lib\\Author')).to.equal(false)
      expect(fileUtils.isStrictSubPath('\\\\?\\C:\\lib\\Author', 'C:\\lib\\Author\\Book')).to.equal(true)
      expect(fileUtils.isStrictSubPath('\\\\server\\share\\lib', '\\\\?\\UNC\\server\\share\\lib\\Author')).to.equal(true)
    })
  })
})
