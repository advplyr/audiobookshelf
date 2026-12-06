const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')

describe('LibraryItem.getPersonalizedShelves', () => {
  let library
  let libraryFolder
  let user

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')

    library = await Database.libraryModel.create({ name: 'Podcasts', mediaType: 'podcast' })
    libraryFolder = await Database.libraryFolderModel.create({ path: '/podcasts', libraryId: library.id })
    user = await Database.userModel.create({
      username: 'tester',
      type: 'user',
      isActive: true,
      permissions: Database.userModel.getDefaultPermissionsForUserType('user'),
      bookmarks: [],
      extraData: {}
    })
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  async function createPodcastItem(createdAt) {
    const podcast = await Database.podcastModel.create({
      title: 'Podcast',
      explicit: false,
      tags: [],
      genres: [],
      numEpisodes: 1,
      createdAt,
      updatedAt: createdAt
    })
    const libraryItem = await Database.libraryItemModel.create({
      path: '/podcasts/podcast',
      isFile: false,
      libraryFiles: [],
      mediaId: podcast.id,
      mediaType: 'podcast',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id,
      createdAt,
      updatedAt: createdAt
    })
    await Database.podcastEpisodeModel.create({
      title: 'Episode',
      podcastId: podcast.id,
      audioFile: {
        ino: '1',
        duration: 120,
        metadata: {
          filename: 'episode.mp3',
          path: '/podcasts/podcast/episode.mp3',
          size: 1024
        }
      },
      chapters: [],
      extraData: {},
      createdAt,
      updatedAt: createdAt
    })
    return libraryItem
  }

  it('returns the recently added shelf when all podcast items are older than 60 days', async () => {
    const oldDate = new Date(Date.now() - 61 * 24 * 60 * 60 * 1000)
    const libraryItem = await createPodcastItem(oldDate)

    const shelves = await Database.libraryItemModel.getPersonalizedShelves(library, user, [], 10)

    expect(shelves).to.have.lengthOf(1)
    expect(shelves[0].id).to.equal('recently-added')
    expect(shelves[0].entities.map((entity) => entity.id)).to.include(libraryItem.id)
  })

  it('returns no shelves for an empty podcast library', async () => {
    const shelves = await Database.libraryItemModel.getPersonalizedShelves(library, user, [], 10)

    expect(shelves).to.deep.equal([])
  })
})
