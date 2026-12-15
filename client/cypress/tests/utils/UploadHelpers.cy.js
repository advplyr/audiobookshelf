import uploadHelpers from '@/mixins/uploadHelpers'
import { Constants } from '@/plugins/constants'

describe('Audiobook archive selection', () => {
  const uploader = { ...uploadHelpers.methods, $constants: Constants }
  uploader.checkFileType = uploader.checkFileType.bind(uploader)

  it('creates a separate book for each ZIP and keeps loose audio files separate', () => {
    const files = ['First.zip', 'Second.ZIP', 'Third.mp3'].map((name) => new File([], name))
    const { items, ignoredFiles } = uploader.getItemsFromFilelist(files, 'book')
    expect(ignoredFiles).to.be.empty
    expect(items.map((item) => item.title)).to.have.members(['First', 'Second', 'Third'])
    expect(items.map((item) => item.index)).to.deep.equal([1, 2, 3])
    for (const item of items) {
      expect(item.itemFiles).to.have.length(1)
      expect(item.otherFiles).to.be.empty
    }
  })

  it('keeps a dropped ZIP intact and uses its name as the title', async () => {
    const file = new File([], 'One Book.zip')
    const drop = { webkitGetAsEntry: () => ({ isFile: true, file: (callback) => callback(file) }) }
    const { items, ignoredFiles } = await uploader.getItemsFromDataTransferItems([drop], 'book')
    expect(ignoredFiles).to.be.empty
    expect(items).to.have.length(1)
    expect(items[0].title).to.equal('One Book')
    expect(items[0].itemFiles).to.deep.equal([file])
  })

  it('ignores ZIPs for podcasts', () => {
    const zip = new File([], 'Podcast.zip')
    const { items, ignoredFiles } = uploader.getItemsFromFilelist([zip], 'podcast')
    expect(items).to.be.empty
    expect(ignoredFiles).to.deep.equal([zip])
  })
})
