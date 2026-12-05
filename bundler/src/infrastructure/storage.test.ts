import { execFileSync } from 'node:child_process'
import * as path from 'node:path'

// The GCS client loads node-fetch with a dynamic import, which Jest's module sandbox
// cannot run, so the real client runs in a child process that loads storage.ts.
// The server sends each body in two writes, as it arrives over a network; with a single
// write the client finishes before the listeners pile up.
const DOWNLOAD_CHECK = `
const http = require('node:http')
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const ts = require('typescript')
require.extensions['.ts'] = (module, filename) => {
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf-8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  })
  module._compile(outputText, filename)
}
const { CRC32C } = require('@google-cloud/storage')
const warnings = []
process.on('warning', (w) => { if (w.name === 'MaxListenersExceededWarning') warnings.push(w.message) })
const body = Buffer.alloc(40 * 1024, 7)
const crc32c = new CRC32C(); crc32c.update(body)
const hash = 'crc32c=' + crc32c.toString() + ',md5=' + createHash('md5').update(body).digest('base64')
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-length': body.length, 'x-goog-hash': hash, 'x-goog-stored-content-encoding': 'identity' })
  res.write(body.subarray(0, 1024))
  setTimeout(() => res.end(body.subarray(1024)), 2)
})
server.listen(0, '127.0.0.1', async () => {
  process.env.ENVIRONMENT = 'local'
  process.env.STORAGE_LOCAL_DEVELOPMENT_ENDPOINT = 'http://127.0.0.1:' + server.address().port
  const storage = require('./src/infrastructure/storage')
  let intact = true
  try {
    for (let i = 0; i < 5; i++) {
      const result = await storage.downloadFileFromBucket('bucket')('clips/clip-' + i + '.mp3')()
      intact = intact && result._tag === 'Right' && result.right.equals(body)
    }
    const chunks = []
    for await (const chunk of storage.streamDownloadFileFromBucket('bucket')('release.tar.gz')) chunks.push(chunk)
    intact = intact && Buffer.concat(chunks).equals(body)
  } finally {
    server.close()
  }
  const defaultMaxListeners = require('node:events').defaultMaxListeners
  setImmediate(() => console.log(JSON.stringify({ intact, warnings, defaultMaxListeners })))
})
`

describe('storage downloads through the GCS client', () => {
  it('downloads clips and streams intact without a listener warning or a global limit change', () => {
    const out = execFileSync(process.execPath, ['-e', DOWNLOAD_CHECK], {
      cwd: path.resolve(__dirname, '../..'),
      encoding: 'utf-8',
      // Only what the check needs: an inherited STORAGE_EMULATOR_HOST or HTTP(S)_PROXY
      // would send the client somewhere other than the local server.
      env: { PATH: process.env.PATH ?? '', LOG_LEVEL: 'silent' },
      timeout: 30_000,
    })
    expect(JSON.parse(out.trim().split('\n').pop() ?? '')).toEqual({
      intact: true,
      warnings: [],
      defaultMaxListeners: 10,
    })
  }, 40_000)
})
