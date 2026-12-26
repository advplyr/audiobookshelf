const { expect } = require('chai')
const Path = require('path')
const Os = require('os')
const fs = require('fs/promises')
const { execFileSync, spawnSync } = require('child_process')
const { parseFile, updateFile } = require('music-metadata')
const helpers = require('../../../server/utils/musicMetadataHelpers')

function ffmpeg(args) {
  return execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args], { encoding: 'utf8' })
}

function probe(file) {
  return JSON.parse(execFileSync(process.env.FFPROBE_PATH || 'ffprobe', ['-v', 'error', '-show_chapters', '-show_streams', '-of', 'json', file], { encoding: 'utf8' }))
}

function audioHash(file, copy) {
  return ffmpeg(['-i', file, '-map', '0:a:0', ...(copy ? ['-c:a', 'copy'] : ['-c:a', 'pcm_s16le']), '-f', 'hash', '-hash', 'sha256', '-'])
}

describe('QuickTime metadata embedding on real M4B audio', function () {
  this.timeout(20000)
  let directory, file
  const chapters = [{ title: 'Opening 🐱', start: 0, end: 1.25 }, { title: 'Ending', start: 1.25, end: 2.75 }]
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jI6kAAAAASUVORK5CYII=', 'base64')

  before(function () {
    for (const binary of [process.env.FFMPEG_PATH || 'ffmpeg', process.env.FFPROBE_PATH || 'ffprobe']) {
      if (spawnSync(binary, ['-version']).status !== 0) this.skip()
    }
  })

  beforeEach(async () => {
    directory = await fs.mkdtemp(Path.join(Os.tmpdir(), 'abs-quicktime-test-'))
    file = Path.join(directory, 'book.m4b')
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'aac', '-b:a', '64k', '-metadata', 'title=Original', '-metadata', 'artist=Original Author', '-y', file])
  })

  afterEach(async () => {
    if (directory) await fs.rm(directory, { recursive: true, force: true })
  })

  it('writes common fields, a PNG cover and QuickTime chapters while preserving compressed and decoded audio', async () => {
    const cover = Path.join(directory, 'cover.png')
    await fs.writeFile(cover, png)
    const compressedBefore = audioHash(file, true)
    const decodedBefore = audioHash(file, false)
    if (process.platform !== 'win32') await fs.chmod(file, 0o640)
    const statBefore = await fs.stat(file)
    const common = helpers.getCommonMetadata({ media: {
      title: 'Changed', authorName: 'Writer', publishedYear: '2024', description: 'Description', genres: ['Fiction'], narrators: ['Reader'], publisher: 'Publisher'
    } })
    await helpers.addCoverAndMetadataToFile(file, cover, common, chapters, 1, 1)
    const parsed = await parseFile(file, { includeChapters: true })
    expect(parsed.common.title).to.equal('Changed')
    expect(parsed.common.artist).to.equal('Writer')
    expect(parsed.common.albumArtist).to.equal('Writer')
    expect(parsed.common.genres).to.deep.equal(['Fiction'])
    expect(parsed.common.composers).to.deep.equal(['Reader'])
    expect(parsed.common.description).to.deep.equal(['Description'])
    expect(parsed.common.comments[0].text).to.equal('Description')
    expect(parsed.common.copyright).to.equal('Publisher')
    expect(parsed.common.year).to.equal(2024)
    expect(parsed.common.trackNumber).to.equal(1)
    expect(parsed.common.trackTotal).to.equal(1)
    expect(Buffer.from(parsed.common.picture[0].data)).to.deep.equal(png)
    expect(parsed.common.chapters.map((chapter) => ({ title: chapter.title, start: chapter.start / chapter.timeScale, end: chapter.end / chapter.timeScale }))).to.deep.equal(chapters)
    const ffprobe = probe(file)
    expect(ffprobe.chapters.map((c) => ({ title: c.tags.title, start: Number(c.start_time), end: Number(c.end_time) }))).to.deep.equal(chapters)
    expect(ffprobe.streams.some((s) => s.codec_tag_string === 'text')).to.be.true
    expect(audioHash(file, true)).to.equal(compressedBefore)
    expect(audioHash(file, false)).to.equal(decodedBefore)
    const statAfter = await fs.stat(file)
    expect(statAfter.ino).to.equal(statBefore.ino)
    expect(statAfter.mode).to.equal(statBefore.mode)
  })

  it('converts a real WebP cover without changing audio or QuickTime chapter timing', async () => {
    const cover = Path.join(directory, 'cover.webp')
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=red:s=16x16', '-frames:v', '1', '-y', cover])
    const before = audioHash(file, true)
    await helpers.addCoverAndMetadataToFile(file, cover, {}, chapters, 1, 1)
    const parsed = await parseFile(file, { includeChapters: true })
    expect(parsed.common.picture[0].format).to.equal('image/jpeg')
    expect(parsed.common.chapters).to.have.length(2)
    expect(audioHash(file, true)).to.equal(before)
  })

  it('preserves unselected chapters, cover and native metadata, including hard links; [] removes chapters', async function () {
    await updateFile(file, { picture: [{ format: 'image/png', data: png }], native: { '----:com.example:custom': 'Keep this' } })
    await helpers.addCoverAndMetadataToFile(file, null, {}, chapters, 1, 1)
    const before = await parseFile(file, { includeChapters: true })
    const link = Path.join(directory, 'linked.m4b')
    if (process.platform !== 'win32') await fs.link(file, link)
    await helpers.addCoverAndMetadataToFile(file, null, { title: 'Unrelated edit' }, null, 1, 1)
    const after = await parseFile(file, { includeChapters: true })
    expect(after.common.artist).to.equal('Original Author')
    expect(after.common.chapters).to.deep.equal(before.common.chapters)
    expect(Buffer.from(after.common.picture[0].data)).to.deep.equal(png)
    expect(after.native.iTunes).to.deep.include({ id: '----:com.example:custom', value: 'Keep this' })
    if (process.platform !== 'win32') expect((await parseFile(link)).common.title).to.equal('Unrelated edit')
    await helpers.addCoverAndMetadataToFile(file, null, {}, [], 1, 1)
    expect((await parseFile(file, { includeChapters: true })).common.chapters).to.be.undefined
    expect(probe(file).chapters).to.deep.equal([])
  })

  it('writes more than 255 chapters and titles longer than 255 UTF-8 bytes', async () => {
    const many = Array.from({ length: 1025 }, (_, i) => ({ title: `Chapter ${i + 1}`, start: i / 50, end: (i + 1) / 50 }))
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=25', '-c:a', 'aac', '-b:a', '64k', '-y', file])
    many[0].title = '🐱'.repeat(100)
    const decoded = audioHash(file, false)
    await helpers.addCoverAndMetadataToFile(file, null, {}, many, 1, 1, 25)
    const probed = probe(file).chapters
    expect(probed).to.have.length(1025)
    expect(probed[0].tags.title).to.equal('🐱'.repeat(100))
    expect(probed[1024].tags.title).to.equal('Chapter 1025')
    expect(Number(probed[1024].end_time)).to.be.closeTo(20.5, 0.002)
    expect((await parseFile(file, { includeChapters: true, maxChapterCount: 2000 })).common.chapters).to.have.length(1025)
    expect(audioHash(file, false)).to.equal(decoded)
  })

  it('accepts chapter times which do not line up exactly', async () => {
    for (const [times, expected] of [
      [[[0, 1], [1.25, 3]], [[0, 1.25], [1.25, 3]]],
      [[[0, 1.251], [1.25, 3.03]], [[0, 1.25], [1.25, 3]]],
      [[[0, 1], [1, 1], [1, 3], [4, 5]], [[0, 1], [1, 3]]]
    ]) {
      await helpers.addCoverAndMetadataToFile(file, null, {}, times.map(([start, end], i) => ({ title: `c${i}`, start, end })), 1, 1, 3)
      const probed = probe(file).chapters.map((c) => [Number(c.start_time), Number(c.end_time)])
      expect(probed).to.have.length(expected.length)
      expected.flat().forEach((time, i) => expect(probed.flat()[i]).to.be.closeTo(time, 0.05))
    }
  })
})
