const { expect } = require('chai')
const sinon = require('sinon')

const AudioFileScanner = require('../../../server/scanner/AudioFileScanner')
const LogLevel = require('../../../server/utils/constants').LogLevel

describe('AudioFileScanner.getBookChaptersFromAudioFiles (#5847)', () => {
  let libraryScan

  beforeEach(() => {
    libraryScan = {
      addLog: sinon.spy()
    }
  })

  afterEach(() => {
    sinon.restore()
  })

  it('returns empty array when audioFiles is empty, null, or undefined', () => {
    expect(AudioFileScanner.getBookChaptersFromAudioFiles('Book', [], libraryScan)).to.deep.equal([])
    expect(AudioFileScanner.getBookChaptersFromAudioFiles('Book', null, libraryScan)).to.deep.equal([])
    expect(AudioFileScanner.getBookChaptersFromAudioFiles('Book', undefined, libraryScan)).to.deep.equal([])
  })

  it('extracts embedded chapters from files 1+ even when file 0 has no chapters', () => {
    const audioFiles = [
      {
        duration: 60,
        metaTags: {},
        metadata: { path: '/book/00-intro.mp3', filename: '00-intro.mp3' },
        chapters: []
      },
      {
        duration: 120,
        metaTags: {},
        metadata: { path: '/book/01-part1.mp3', filename: '01-part1.mp3' },
        chapters: [
          { id: 0, start: 0, end: 60, title: 'Ch 1' },
          { id: 1, start: 60, end: 120, title: 'Ch 2' }
        ]
      },
      {
        duration: 90,
        metaTags: {},
        metadata: { path: '/book/02-part2.mp3', filename: '02-part2.mp3' },
        chapters: [{ id: 0, start: 0, end: 90, title: 'Ch 3' }]
      }
    ]

    const chapters = AudioFileScanner.getBookChaptersFromAudioFiles('Book', audioFiles, libraryScan)
    expect(chapters).to.deep.equal([
      { id: 0, start: 60, end: 120, title: 'Ch 1' },
      { id: 1, start: 120, end: 180, title: 'Ch 2' },
      { id: 2, start: 180, end: 270, title: 'Ch 3' }
    ])
  })

  it('extracts chapters across all files when each file has a single chapter at start 0 with the same generic title', () => {
    const audioFiles = [
      {
        duration: 100,
        metaTags: {},
        metadata: { path: '/book/01.mp3', filename: '01.mp3' },
        chapters: [{ id: 0, start: 0, end: 100, title: 'Chapter' }]
      },
      {
        duration: 100,
        metaTags: {},
        metadata: { path: '/book/02.mp3', filename: '02.mp3' },
        chapters: [{ id: 0, start: 0, end: 100, title: 'Chapter' }]
      },
      {
        duration: 150,
        metaTags: {},
        metadata: { path: '/book/03.mp3', filename: '03.mp3' },
        chapters: [{ id: 0, start: 0, end: 150, title: 'Chapter' }]
      }
    ]

    const chapters = AudioFileScanner.getBookChaptersFromAudioFiles('Book', audioFiles, libraryScan)
    expect(chapters).to.deep.equal([
      { id: 0, start: 0, end: 100, title: 'Chapter' },
      { id: 1, start: 100, end: 200, title: 'Chapter' },
      { id: 2, start: 200, end: 350, title: 'Chapter' }
    ])
  })

  it('extracts per-file chapters when all files share identical multi-chapter structure that fits within file 0 duration', () => {
    const perFileChapters = [
      { id: 0, start: 0, end: 50, title: 'Part 1' },
      { id: 1, start: 50, end: 100, title: 'Part 2' }
    ]
    const audioFiles = [
      {
        duration: 100,
        metaTags: {},
        metadata: { path: '/book/01.mp3', filename: '01.mp3' },
        chapters: perFileChapters.map((c) => ({ ...c }))
      },
      {
        duration: 100,
        metaTags: {},
        metadata: { path: '/book/02.mp3', filename: '02.mp3' },
        chapters: perFileChapters.map((c) => ({ ...c }))
      }
    ]

    const chapters = AudioFileScanner.getBookChaptersFromAudioFiles('Book', audioFiles, libraryScan)
    expect(chapters).to.deep.equal([
      { id: 0, start: 0, end: 50, title: 'Part 1' },
      { id: 1, start: 50, end: 100, title: 'Part 2' },
      { id: 2, start: 100, end: 150, title: 'Part 1' },
      { id: 3, start: 150, end: 200, title: 'Part 2' }
    ])
  })

  it('uses only first file chapters when all files share an identical multi-chapter book table', () => {
    const sharedTable = [
      { id: 0, start: 0, end: 100, title: 'Chapter 1' },
      { id: 1, start: 100, end: 250, title: 'Chapter 2' }
    ]
    const audioFiles = [
      {
        duration: 100,
        metaTags: {},
        metadata: { path: '/book/01.mp3', filename: '01.mp3' },
        chapters: sharedTable
      },
      {
        duration: 150,
        metaTags: {},
        metadata: { path: '/book/02.mp3', filename: '02.mp3' },
        chapters: sharedTable.map((c) => ({ ...c }))
      }
    ]

    const chapters = AudioFileScanner.getBookChaptersFromAudioFiles('Book', audioFiles, libraryScan)
    expect(chapters).to.deep.equal(sharedTable)
  })

  it('uses only first file chapters when all files share a single book-wide chapter extending beyond file 0 duration', () => {
    const sharedSingle = [{ id: 0, start: 0, end: 300, title: 'Full Book' }]
    const audioFiles = [
      {
        duration: 100,
        metaTags: {},
        metadata: { path: '/book/01.mp3', filename: '01.mp3' },
        chapters: sharedSingle.map((c) => ({ ...c }))
      },
      {
        duration: 200,
        metaTags: {},
        metadata: { path: '/book/02.mp3', filename: '02.mp3' },
        chapters: sharedSingle.map((c) => ({ ...c }))
      }
    ]

    const chapters = AudioFileScanner.getBookChaptersFromAudioFiles('Book', audioFiles, libraryScan)
    expect(chapters).to.deep.equal(sharedSingle)
  })

  it('handles single-file book with embedded chapters and filters invalid (< 0.1s) chapters', () => {
    const audioFiles = [
      {
        duration: 120,
        metaTags: {},
        metadata: { path: '/book/single.m4b', filename: 'single.m4b' },
        chapters: [
          { id: 0, start: 0, end: 0.05, title: 'Tiny' },
          { id: 1, start: 0.05, end: 60, title: 'Real Ch 1' },
          { id: 2, start: 60, end: 120, title: 'Real Ch 2' }
        ]
      }
    ]

    const chapters = AudioFileScanner.getBookChaptersFromAudioFiles('Book', audioFiles, libraryScan)
    expect(chapters).to.deep.equal([
      { id: 0, start: 0.05, end: 60, title: 'Real Ch 1' },
      { id: 1, start: 60, end: 120, title: 'Real Ch 2' }
    ])
    expect(libraryScan.addLog.calledWith(LogLevel.WARN, sinon.match('Tiny'))).to.equal(true)
  })

  it('filters < 0.1s chapters in multi-file books and handles duration: 0 gracefully', () => {
    const audioFiles = [
      {
        duration: 0,
        metaTags: {},
        metadata: { path: '/book/01.mp3', filename: '01.mp3' },
        chapters: [
          { id: 0, start: 0, end: 0.02, title: 'Artifact' },
          { id: 1, start: 0, end: 40, title: 'Ch 1' }
        ]
      },
      {
        duration: 60,
        metaTags: {},
        metadata: { path: '/book/02.mp3', filename: '02.mp3' },
        chapters: [{ id: 0, start: 0, end: 60, title: 'Ch 2' }]
      }
    ]

    const chapters = AudioFileScanner.getBookChaptersFromAudioFiles('Book', audioFiles, libraryScan)
    expect(chapters).to.deep.equal([
      { id: 0, start: 0, end: 40, title: 'Ch 1' },
      { id: 1, start: 40, end: 100, title: 'Ch 2' }
    ])
    expect(libraryScan.addLog.calledWith(LogLevel.WARN, sinon.match('Artifact'))).to.equal(true)
  })

  it('extracts per-file chapters when files 0 and 1 share chapters but file 2 differs', () => {
    const audioFiles = [
      {
        duration: 100,
        metaTags: {},
        metadata: { path: '/book/01.mp3', filename: '01.mp3' },
        chapters: [
          { id: 0, start: 0, end: 50, title: 'Intro' },
          { id: 1, start: 50, end: 100, title: 'Part A' }
        ]
      },
      {
        duration: 100,
        metaTags: {},
        metadata: { path: '/book/02.mp3', filename: '02.mp3' },
        chapters: [
          { id: 0, start: 0, end: 50, title: 'Intro' },
          { id: 1, start: 50, end: 100, title: 'Part A' }
        ]
      },
      {
        duration: 80,
        metaTags: {},
        metadata: { path: '/book/03.mp3', filename: '03.mp3' },
        chapters: [{ id: 0, start: 0, end: 80, title: 'Finale' }]
      }
    ]

    const chapters = AudioFileScanner.getBookChaptersFromAudioFiles('Book', audioFiles, libraryScan)
    expect(chapters).to.have.lengthOf(5)
    expect(chapters[4]).to.deep.equal({ id: 4, start: 200, end: 280, title: 'Finale' })
  })
})
