const { expect } = require('chai')
const sinon = require('sinon')
const fs = require('../../../server/libs/fsExtra')
const ffmpegHelpers = require('../../../server/utils/ffmpegHelpers')
const helpers = require('../../../server/utils/musicMetadataHelpers')

const png = Buffer.from('89504e470d0a1a0a', 'hex')
const jpeg = Buffer.from('ffd8ffe0', 'hex')

describe('musicMetadataHelpers', () => {
  afterEach(() => sinon.restore())

  it('maps audiobook metadata directly to common fields without FFmpeg escaping', () => {
    const item = { media: {
      title: 'Book; = #\n', subtitle: 'Subtitle', authorName: 'Author', genres: ['Fiction', 'Fantasy'],
      publishedYear: 2024, description: 'Description', narrators: ['Narrator One', 'Narrator Two'], publisher: 'Publisher',
      series: [{ name: 'Series', bookSeries: { sequence: '2' } }, { name: 'Other', bookSeries: { sequence: null } }]
    } }
    expect(helpers.getCommonMetadata(item)).to.deep.equal({
      title: 'Book; = #\n', artist: 'Author', albumArtist: 'Author', album: 'Book; = #\n: Subtitle', genres: ['Fiction', 'Fantasy'],
      date: '2024', comments: [{ text: 'Description' }], description: ['Description'], composers: ['Narrator One', 'Narrator Two'],
      copyright: 'Publisher', grouping: 'Series #2; Other'
    })
  })

  it('omits missing fields instead of deleting existing tags and snapshots lists', () => {
    expect(helpers.getCommonMetadata({ media: { genres: [], narrators: [] } })).to.deep.equal({})
    const item = { media: { genres: ['Fiction'], narrators: ['Narrator'] } }
    const patch = helpers.getCommonMetadata(item)
    item.media.genres.push('Other')
    item.media.narrators.push('Other')
    expect(patch.genres).to.deep.equal(['Fiction'])
    expect(patch.composers).to.deep.equal(['Narrator'])
  })

  it('only selects the MP4 writer for MP4 MIME types', () => {
    for (const mime of ['audio/mp4', 'audio/x-m4a', 'audio/x-m4b', 'video/mp4']) expect(helpers.isMp4(mime)).to.be.true
    for (const mime of [null, undefined, 'audio/mpeg', 'audio/flac', 'audio/aac']) expect(helpers.isMp4(mime)).to.be.false
  })

  it('writes QuickTime chapters in seconds, retaining explicit ends and track totals', async () => {
    const write = sinon.stub().resolves()
    const progress = sinon.spy()
    const patch = { title: 'Book' }
    const chapters = [{ id: 9, title: 'Start', start: 0.125, end: 1.75 }, { start: 1.75, end: 2.5 }]
    await helpers.addCoverAndMetadataToFile('book.m4b', null, patch, chapters, 2, 3, progress, write)
    expect(write.calledOnceWithExactly('book.m4b', {
      title: 'Book', trackNumber: 2, trackTotal: 3, chapters: [
        { title: 'Start', start: 0.125, end: 1.75, timeScale: 1 },
        { title: '', start: 1.75, end: 2.5, timeScale: 1 }
      ]
    }, { mp4ChapterFormat: 'quicktime', atomic: false })).to.be.true
    expect(patch).to.deep.equal({ title: 'Book' })
    expect(chapters[0]).to.have.property('id', 9)
    expect(progress.args).to.deep.equal([[0], [100]])
  })

  it('preserves unselected chapters and covers; an empty chapter list explicitly removes chapters', async () => {
    const write = sinon.stub().resolves()
    for (const chapters of [null, undefined]) {
      await helpers.addCoverAndMetadataToFile('book.m4b', null, {}, chapters, 0, 1, null, write)
      expect(write.lastCall.args[1]).to.deep.equal({})
    }
    await helpers.addCoverAndMetadataToFile('book.m4b', null, {}, [], 1, 1, null, write)
    expect(write.lastCall.args[1].chapters).to.deep.equal([])
  })

  for (const [bytes, format] of [[png, 'image/png'], [jpeg, 'image/jpeg']]) {
    it(`reads ${format} from bytes rather than trusting the cover extension`, async () => {
      sinon.stub(fs, 'readFile').resolves(bytes)
      const convert = sinon.stub(ffmpegHelpers, 'resizeImage')
      const write = sinon.stub().resolves()
      await helpers.addCoverAndMetadataToFile('book.m4b', 'cover.wrong', {}, null, 1, 1, null, write)
      expect(write.firstCall.args[1].picture).to.deep.equal([{ format, data: bytes }])
      expect(convert.notCalled).to.be.true
    })
  }

  it('converts unsupported cover formats without remuxing audio and cleans temporary files', async () => {
    sinon.stub(fs, 'readFile').onFirstCall().resolves(Buffer.from('RIFFwebp')).onSecondCall().resolves(jpeg)
    sinon.stub(fs, 'mkdtemp').resolves('/tmp/abs-cover-test')
    const remove = sinon.stub(fs, 'remove').resolves()
    const convert = sinon.stub(ffmpegHelpers, 'resizeImage').resolves('/tmp/abs-cover-test/cover.jpg')
    const write = sinon.stub().resolves()
    await helpers.addCoverAndMetadataToFile('book.m4b', 'cover.webp', {}, null, 1, 1, null, write)
    expect(convert.calledOnceWithExactly('cover.webp', '/tmp/abs-cover-test/cover.jpg', null, null)).to.be.true
    expect(write.firstCall.args[1].picture).to.deep.equal([{ format: 'image/jpeg', data: jpeg }])
    expect(remove.calledOnceWithExactly('/tmp/abs-cover-test')).to.be.true
  })

  it('fails before writing when cover conversion fails and cleans its temporary files', async () => {
    sinon.stub(fs, 'readFile').resolves(Buffer.from('invalid'))
    sinon.stub(fs, 'mkdtemp').resolves('/tmp/abs-cover-test')
    const remove = sinon.stub(fs, 'remove').resolves()
    sinon.stub(ffmpegHelpers, 'resizeImage').resolves(false)
    const write = sinon.stub().resolves()
    try {
      await helpers.addCoverAndMetadataToFile('book.m4b', 'cover.webp', {}, [], 1, 1, null, write)
      expect.fail('Expected conversion failure')
    } catch (error) {
      expect(error.message).to.equal('Failed to convert cover image')
    }
    expect(write.notCalled).to.be.true
    expect(remove.calledOnce).to.be.true
  })

  it('rejects invalid converted cover bytes before writing', async () => {
    sinon.stub(fs, 'readFile').resolves(Buffer.from('invalid'))
    sinon.stub(fs, 'mkdtemp').resolves('/tmp/abs-cover-test')
    const remove = sinon.stub(fs, 'remove').resolves()
    sinon.stub(ffmpegHelpers, 'resizeImage').resolves('/tmp/abs-cover-test/cover.jpg')
    const write = sinon.stub().resolves()
    try {
      await helpers.addCoverAndMetadataToFile('book.m4b', 'cover.webp', {}, [], 1, 1, null, write)
      expect.fail('Expected invalid converted cover failure')
    } catch (error) {
      expect(error.message).to.equal('Converted cover must be JPEG or PNG')
    }
    expect(write.notCalled).to.be.true
    expect(remove.calledOnce).to.be.true
  })

  it('propagates writer failures without lossy fallback or completed progress', async () => {
    const error = new Error('Unsupported chapter end')
    const write = sinon.stub().rejects(error)
    const fallback = sinon.stub(ffmpegHelpers, 'addCoverAndMetadataToFile')
    const progress = sinon.spy()
    try {
      await helpers.addCoverAndMetadataToFile('book.m4b', null, {}, [], 1, 1, progress, write)
      expect.fail('Expected writer rejection')
    } catch (caught) {
      expect(caught).to.equal(error)
    }
    expect(fallback.notCalled).to.be.true
    expect(progress.args).to.deep.equal([[0]])
  })
})
