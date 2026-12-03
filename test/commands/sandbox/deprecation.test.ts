import {Config} from '@oclif/core'
import {runCommand} from '@oclif/test'
import {expect} from 'chai'
import * as fs from 'node:fs'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/** oclif wraps a warning across ` ›   ` prefixed lines; join it back into one line. */
function unwrap(stderr: string): string {
  return stderr.replaceAll(/\s*›\s*/g, ' ').replaceAll(/\s+/g, ' ')
}

describe('sandbox commands are hidden and deprecated', () => {
  let config: Config
  let dir: string
  let savedConfigEnv: string | undefined

  before(async () => {
    config = await Config.load(root)
  })

  beforeEach(() => {
    // An empty credentials file: the command fails on the missing profile,
    // after oclif has printed the deprecation notice.
    dir = mkdtempSync(join(tmpdir(), 'xano-sandbox-deprecation-'))
    fs.writeFileSync(join(dir, 'credentials.yaml'), 'profiles: {}\n')
    savedConfigEnv = process.env.XANO_CONFIG
    process.env.XANO_CONFIG = join(dir, 'credentials.yaml')
  })

  afterEach(() => {
    if (savedConfigEnv === undefined) delete process.env.XANO_CONFIG
    else process.env.XANO_CONFIG = savedConfigEnv
    fs.rmSync(dir, {force: true, recursive: true})
  })

  it('marks every sandbox command hidden and deprecated', () => {
    const sandbox = config.commands.filter((c) => c.id === 'sandbox' || c.id.startsWith('sandbox:'))
    expect(sandbox.length).to.be.greaterThan(10)
    for (const cmd of sandbox) {
      expect(cmd.hidden, `${cmd.id} hidden`).to.equal(true)
      expect(cmd.state, `${cmd.id} state`).to.equal('deprecated')
    }
  })

  it('hides the sandbox topics', () => {
    const topics = config.topics.filter((t) => t.name === 'sandbox' || t.name.startsWith('sandbox:'))
    expect(topics.length).to.be.greaterThan(0)
    for (const topic of topics) {
      expect(topic.hidden, `${topic.name} hidden`).to.equal(true)
    }
  })

  it('leaves sandbox out of the root help and keeps ephemeral in it', async () => {
    const {stdout} = await runCommand('--help')
    expect(stdout).to.not.match(/^\s+sandbox\b/m)
    expect(stdout).to.match(/^\s+ephemeral\b/m)
  })

  it('points a sandbox command with an ephemeral equivalent at that command', async () => {
    const {stderr} = await runCommand('sandbox push')
    const notice = unwrap(stderr)
    expect(notice).to.contain('"xano sandbox push" is deprecated')
    expect(notice).to.contain('Use "xano ephemeral push" instead')
  })

  it('points sandbox impersonate, an alias of review, at ephemeral impersonate', async () => {
    const {stderr} = await runCommand('sandbox impersonate')
    const notice = unwrap(stderr)
    expect(notice).to.contain('"xano sandbox impersonate" is deprecated')
    expect(notice).to.contain('Use "xano ephemeral impersonate" instead')
  })

  it('points a sandbox command without an equivalent at the ephemeral commands', async () => {
    const {stderr} = await runCommand('sandbox env list')
    const notice = unwrap(stderr)
    expect(notice).to.contain('"xano sandbox env list" is deprecated')
    expect(notice).to.contain('xano ephemeral --help')
  })
})
