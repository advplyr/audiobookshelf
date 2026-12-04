import MultiSelect from '@/components/ui/MultiSelect.vue'

describe('<MultiSelect /> case-insensitive values', () => {
  const mountMultiSelect = (selected, items) => {
    cy.mount({
      components: { MultiSelect },
      data() {
        return {
          selected,
          items
        }
      },
      template: '<multi-select v-model="selected" :items="items" case-insensitive label="Tags" />'
    })
  }

  it('replaces a selected chip when only the casing changes', () => {
    mountMultiSelect(['Space opera'], ['Space opera'])

    cy.get('input').type('Space Opera{enter}')

    cy.get('[role="listitem"]').should('have.length', 1)
    cy.get('[role="listitem"]').first().should('contain.text', 'Space Opera')
    cy.get('input').blur()
    cy.get('ul[role="listbox"]').should('not.be.visible')
    cy.screenshot('case-only-chip-replacement')
  })

  it('reuses the existing library casing for a case-insensitive match', () => {
    mountMultiSelect([], ['Space opera'])

    cy.get('input').type('SPACE OPERA{enter}')

    cy.get('[role="listitem"]').should('have.length', 1)
    cy.get('[role="listitem"]').first().should('contain.text', 'Space opera')
    cy.get('input').blur()
    cy.get('ul[role="listbox"]').should('not.be.visible')
    cy.screenshot('existing-library-casing-reuse')
  })
})
