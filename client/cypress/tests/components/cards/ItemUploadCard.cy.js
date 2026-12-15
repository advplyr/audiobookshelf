import ItemUploadCard from '@/components/cards/ItemUploadCard.vue'
import LoadingIndicator from '@/components/ui/LoadingIndicator.vue'
import UploadPage from '@/pages/upload/index.vue'

describe('Upload progress', () => {
  function mountUpload(filetype, socket) {
    const file = new File([], `Book.${filetype}`)
    file.filetype = filetype
    const item = { index: 1, title: 'Book', itemFiles: [file], otherFiles: [], ignoredFiles: [] }
    const stubs = { 'ui-loading-indicator': LoadingIndicator, 'ui-text-input-with-label': true, 'ui-text-input': true, 'ui-tooltip': true, 'tables-uploaded-files-table': true, 'widgets-alert': true }
    cy.mount(ItemUploadCard, { propsData: { item, mediaType: 'book' }, stubs }).then(({ wrapper }) => {
      const card = wrapper.vm
      card.setUploadStatus('uploading')
      let finish
      const request = new Promise((resolve) => { finish = resolve })
      const page = {
        $root: { socket },
        $randomId: () => 'current',
        $axios: {
          $post(url, form, config) {
            expect(form.has('uploadId')).to.equal(!!socket && filetype === 'zip')
            config.onUploadProgress({ lengthComputable: true, loaded: 100, total: 100 })
            return request
          }
        },
        updateItemCardProgress: (index, progress) => card.setUploadProgress(progress)
      }
      const upload = UploadPage.methods.uploadItem.call(page, card.getData())
      return { card, finish: () => { finish(); return upload } }
    }).as('upload')
  }

  it('switches to unpacked bytes for the current ZIP and ignores late upload events', () => {
    const socket = { connected: true, on: cy.stub(), off: cy.stub() }
    mountUpload('zip', socket)
    cy.contains('Uploading...').should('be.visible')
    cy.contains('100% (100 Bytes / 100 Bytes)').should('be.visible')
    cy.then(() => socket.on.firstCall.args[1]({ uploadId: 'other', loaded: 1, total: 2 }))
    cy.contains('Uploading...').should('be.visible')
    cy.get('@upload').then(({ card }) => {
      socket.on.firstCall.args[1]({ uploadId: 'current', loaded: 50, total: 200 })
      card.setUploadProgress({ loaded: 100, total: 100 })
    })
    cy.contains('Extracting...').should('be.visible')
    cy.contains('25% (50 Bytes / 200 Bytes)').should('be.visible')
    cy.get('@upload').then(({ finish }) => finish())
    cy.then(() => expect(socket.off).to.have.been.calledWith('zip_extract_progress', socket.on.firstCall.args[1]))
  })

  it('shows just the extraction spinner when live progress is unavailable', () => {
    mountUpload('zip', null)
    cy.contains('Extracting...').should('be.visible')
    cy.contains('100%').should('not.exist')
    cy.get('@upload').then(({ finish }) => finish())
  })

  it('keeps the normal upload label for audio files', () => {
    mountUpload('mp3', null)
    cy.contains('Uploading...').should('be.visible')
    cy.get('@upload').then(({ finish }) => finish())
  })
})
