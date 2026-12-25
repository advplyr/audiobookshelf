const { expect } = require('chai')
const express = require('express')
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const zlib = require('zlib')

const jsonCompression = require('../../../server/utils/jsonCompression')

function request(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
  })
}

describe('jsonCompression', () => {
  let server
  let port
  let tmpDir
  let jsonFilePath
  const bigPayload = { results: Array.from({ length: 500 }, (_, i) => ({ id: `item-${i}`, title: 'A fairly repetitive title' })) }

  before((done) => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-json-compression-'))
    jsonFilePath = path.join(tmpDir, 'metadata.json')
    fs.writeFileSync(jsonFilePath, JSON.stringify(bigPayload))

    const app = express()
    app.use(jsonCompression())
    app.get('/json', (req, res) => res.json(bigPayload))
    app.get('/file', (req, res) => res.sendFile(jsonFilePath))
    app.get('/download', (req, res) => res.download(jsonFilePath))
    app.get('/small', (req, res) => res.json({ ok: true }))
    app.get('/text', (req, res) => res.type('text/plain').send('x'.repeat(5000)))
    // Mimics ApiCacheManager replaying a cached body with cached headers
    app.get('/cached', (req, res) => {
      res.set({ 'content-type': 'application/json; charset=utf-8' })
      res.status(200)
      res.send(JSON.stringify(bigPayload))
    })
    server = app.listen(0, '127.0.0.1', () => {
      port = server.address().port
      done()
    })
  })

  after((done) => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    server.close(done)
  })

  it('does not compress JSON files served with sendFile or download', async () => {
    for (const route of ['/file', '/download']) {
      const res = await request(port, route, { 'Accept-Encoding': 'gzip' })
      expect(res.status).to.equal(200)
      expect(res.headers['content-encoding'], route).to.be.undefined
      expect(Number(res.headers['content-length'])).to.equal(fs.statSync(jsonFilePath).size)
      expect(JSON.parse(res.body.toString())).to.deep.equal(bigPayload)
    }
  })

  it('gzips large JSON responses when the client accepts gzip', async () => {
    const res = await request(port, '/json', { 'Accept-Encoding': 'gzip' })
    expect(res.status).to.equal(200)
    expect(res.headers['content-encoding']).to.equal('gzip')
    const decoded = JSON.parse(zlib.gunzipSync(res.body).toString())
    expect(decoded).to.deep.equal(bigPayload)
    expect(res.body.length).to.be.lessThan(JSON.stringify(bigPayload).length / 5)
  })

  it('uses brotli when preferred by the client', async () => {
    const res = await request(port, '/json', { 'Accept-Encoding': 'br' })
    expect(res.headers['content-encoding']).to.equal('br')
    expect(JSON.parse(zlib.brotliDecompressSync(res.body).toString())).to.deep.equal(bigPayload)
  })

  it('does not compress when the client does not accept compression', async () => {
    const res = await request(port, '/json', { 'Accept-Encoding': 'identity' })
    expect(res.headers['content-encoding']).to.be.undefined
    expect(JSON.parse(res.body.toString())).to.deep.equal(bigPayload)
  })

  it('does not compress when the client sends no Accept-Encoding header', async () => {
    const res = await request(port, '/json')
    expect(res.headers['content-encoding']).to.be.undefined
    expect(JSON.parse(res.body.toString())).to.deep.equal(bigPayload)
  })

  it('prefers brotli over gzip when the client accepts both', async () => {
    const res = await request(port, '/json', { 'Accept-Encoding': 'gzip, deflate, br' })
    expect(res.headers['content-encoding']).to.equal('br')
    expect(res.headers.vary).to.match(/accept-encoding/i)
    expect(JSON.parse(zlib.brotliDecompressSync(res.body).toString())).to.deep.equal(bigPayload)
  })

  it('does not compress responses below the threshold', async () => {
    const res = await request(port, '/small', { 'Accept-Encoding': 'gzip' })
    expect(res.headers['content-encoding']).to.be.undefined
  })

  it('does not compress non-JSON responses', async () => {
    const res = await request(port, '/text', { 'Accept-Encoding': 'gzip' })
    expect(res.headers['content-encoding']).to.be.undefined
    expect(res.body.toString()).to.equal('x'.repeat(5000))
  })

  it('does not compress range requests', async () => {
    const res = await request(port, '/json', { 'Accept-Encoding': 'gzip', Range: 'bytes=0-10' })
    expect(res.headers['content-encoding']).to.be.undefined
  })

  it('compresses responses replayed via res.send with preset headers (ApiCacheManager)', async () => {
    const res = await request(port, '/cached', { 'Accept-Encoding': 'gzip' })
    expect(res.headers['content-encoding']).to.equal('gzip')
    expect(JSON.parse(zlib.gunzipSync(res.body).toString())).to.deep.equal(bigPayload)
  })
})
