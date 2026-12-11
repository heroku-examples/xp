import {expect} from 'chai'
import * as http from 'http'
import {AddressInfo} from 'net'
import {forwardToLocal} from '../../src/utils/tunnel'

describe('tunnel forwardToLocal', () => {
  let server: http.Server
  let port: number
  let seen: {method?: string; url?: string; host?: string; body: string}

  before(done => {
    server = http.createServer((req, res) => {
      let body = ''
      req.on('data', chunk => (body += chunk))
      req.on('end', () => {
        seen = {method: req.method, url: req.url, host: req.headers.host, body}
        res.setHeader('set-cookie', ['a=1', 'b=2'])
        res.statusCode = 201
        res.end('local says hi')
      })
    }).listen(0, '127.0.0.1', () => {
      port = (server.address() as AddressInfo).port
      done()
    })
  })

  after(() => {
    server.close()
  })

  it('replays the request on the local app and returns its response', async () => {
    const res = await forwardToLocal(port, {
      id: '1',
      method: 'POST',
      uri: '/a?b=1',
      headers: {Host: ['my-app.herokuapp.com'], 'X-Test': ['yes']},
      body: Buffer.from('payload').toString('base64'),
    })

    expect(seen).to.deep.equal({method: 'POST', url: '/a?b=1', host: `localhost:${port}`, body: 'payload'})
    expect(res.status).to.equal(201)
    expect(Buffer.from(res.body, 'base64').toString()).to.equal('local says hi')
    expect(res.headers['set-cookie']).to.deep.equal(['a=1', 'b=2'])
  })

  it('returns a 502 when nothing is listening', async () => {
    const res = await forwardToLocal(1, {id: '2', method: 'GET', uri: '/', headers: {}, body: ''})
    expect(res.status).to.equal(502)
  })
})
