const { expect } = require('chai')
const Auth = require('../../server/Auth')

describe('Auth', function () {
  describe('authNotNeeded', function () {
    let originalRouterBasePath

    beforeEach(function () {
      originalRouterBasePath = global.RouterBasePath
    })

    afterEach(function () {
      global.RouterBasePath = originalRouterBasePath
    })

    for (const basePath of ['', '/audiobookshelf']) {
      describe(`with router base path "${basePath}"`, function () {
        let auth

        beforeEach(function () {
          global.RouterBasePath = basePath
          auth = new Auth()
        })

        for (const prefix of ['/api', '/v3/api']) {
          it(`skips auth for GET cover and author image under ${prefix}`, function () {
            expect(auth.authNotNeeded({ method: 'GET', path: `${basePath}${prefix}/items/li1/cover` })).to.be.true
            expect(auth.authNotNeeded({ method: 'GET', path: `${basePath}${prefix}/authors/au1/image` })).to.be.true
          })

          it(`requires auth for other routes and methods under ${prefix}`, function () {
            expect(auth.authNotNeeded({ method: 'GET', path: `${basePath}${prefix}/items/li1` })).to.be.false
            expect(auth.authNotNeeded({ method: 'POST', path: `${basePath}${prefix}/items/li1/cover` })).to.be.false
          })
        }

        it('skips auth for router-relative cover paths', function () {
          expect(auth.authNotNeeded({ method: 'GET', path: '/items/li1/cover' })).to.be.true
        })

        it('does not treat other version prefixes as API paths', function () {
          expect(auth.authNotNeeded({ method: 'GET', path: `${basePath}/v4/api/items/li1/cover` })).to.be.false
        })
      })
    }
  })
})
