import {runCommand} from '@oclif/test'
import {expect} from 'chai'
import {createHash} from 'node:crypto'
import * as fs from 'node:fs'
import path from 'node:path'

import {json, policyFixture} from '../../../helpers/policy-fixture.js'

// DEV-9027: a push from a directory with .xano/sync_state.json sends the server version each file was
// last pulled or pushed at (`base`), so the server refuses it when the object changed there since; it
// sends only the files edited since, so a file edited only on the server is not pushed back over that
// edit; --overwrite pushes as before. A pull records the versions.
const fn = (name: string, guid: string, value: string) =>
  `function ${name} {\n  guid = "${guid}"\n  input {\n    text name?\n  }\n\n  stack {\n    var $v1 {\n      value = "${value}"\n    }\n  }\n\n  response = $v1\n}\n`
const sha = (content: string) => createHash('sha256').update(content).digest('hex')
/** A warning as one line: oclif wraps it at the terminal width behind a ` › ` gutter. */
const oneLine = (text: string) => text.replaceAll(/\s*›\s*/g, ' ').replaceAll(/\s+/g, ' ').trim()

describe('workspace push conflict check (DEV-9027)', () => {
  const fixture = policyFixture()
  const GUID_A = 'guidAAAAAAAAAAAAAAAAAAAAAAA'
  const GUID_B = 'guidBBBBBBBBBBBBBBBBBBBBBBB'
  const VERSION_A = '0123456789abcdef'
  const VERSION_B = 'fedcba9876543210'
  let dir: string

  const record = (): {targets: Array<{files: Record<string, {version?: string}>}>} => JSON.parse(fs.readFileSync(path.join(dir, '.xano', 'sync_state.json'), 'utf8'))

  /** fn_a and fn_b as last pulled, at VERSION_A and VERSION_B; fn_b then edited locally. */
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(fixture.directory, 'ws-'))
    fs.mkdirSync(path.join(dir, 'function'))
    fs.mkdirSync(path.join(dir, '.xano'))
    const a = fn('fn_a', GUID_A, 'original_a')
    const b = fn('fn_b', GUID_B, 'original_b')
    fs.writeFileSync(path.join(dir, 'function', 'fn_a.xs'), a)
    fs.writeFileSync(path.join(dir, 'function', 'fn_b.xs'), fn('fn_b', GUID_B, 'AI_EDIT_B'))
    fs.writeFileSync(path.join(dir, '.xano', 'sync_state.json'), JSON.stringify({
      targets: [{
        branch: 'feature',
        branch_created_at: 'b-created',
        files: {
          'function/fn_a.xs': {key: 'function:fn_a', sha256: sha(a), version: VERSION_A},
          'function/fn_b.xs': {key: 'function:fn_b', sha256: sha(b), version: VERSION_B},
        },
        instance_host: 'test.example.com',
        workspace_created_at: 'w-created',
        workspace_id: '1',
      }],
      version: 1,
    }))
  })

  /**
   * The server: `push` answers the import and the preview; `now` is the
   * server's current version of each object (by default what the record holds: nothing moved).
   */
  const serve = (
    push: (url: URL, body?: string) => Response,
    options: {now?: Record<string, string>} = {},
  ) =>
    fixture.route((url, _method, body) => {
      if (url.pathname.endsWith('/workspace/1')) return json({created_at: 'w-created', id: 1})
      if (url.pathname.endsWith('/workspace/1/branch')) return json([{created_at: 'b-created', label: 'feature', live: false}, {created_at: 'l', label: 'v1', live: true}])
      if (url.pathname.endsWith('/knowledge/sync')) return json([])
      if (url.pathname.endsWith('/multidoc/versions')) {
        const now = options.now ?? {[GUID_A]: VERSION_A, [GUID_B]: VERSION_B}
        return json({draft: false, objects: Object.entries(now).map(([guid, version]) => ({guid, name: '', type: 'function', version}))})
      }

      return push(url, body)
    })

  const imports = () => fixture.calls.filter((call) => call.method === 'POST' && call.url.pathname.endsWith('/multidoc'))
  const push = (...args: string[]) => runCommand(['workspace', 'push', '-d', dir, '--no-guids', ...args], fixture.config)

  it('sends only the file edited since the last pull, with its base version', async () => {
    serve(() => json({guid_map: [{guid: GUID_B, name: 'fn_b', type: 'function'}], versions: {[GUID_B]: 'aaaaaaaaaaaaaaaa'}}))
    const result = await push('--force')
    expect(result.error).to.equal(undefined)
    const [call] = imports()
    expect(call.url.searchParams.get('base')).to.equal(`${GUID_B}:${VERSION_B}`)
    expect(call.body).to.include('AI_EDIT_B').and.not.include('fn_a')
  })

  it('checks every file it sends, moved on the server or not, and runs no extra preview under --force', async () => {
    serve(() => json({guid_map: []}), {now: {[GUID_A]: 'dddddddddddddddd', [GUID_B]: VERSION_B}})
    const result = await push('--force', '--sync')
    expect(result.error).to.equal(undefined)
    expect(imports()[0].url.searchParams.get('base')?.split(',').sort()).to.deep.equal([`${GUID_A}:${VERSION_A}`, `${GUID_B}:${VERSION_B}`].sort())
    expect(fixture.calls.some((call) => call.url.pathname.endsWith('/multidoc/dry-run'))).to.equal(false)
  })

  it('drops objects that have not moved on the server first when the versions do not fit one request', async () => {
    const record = JSON.parse(fs.readFileSync(path.join(dir, '.xano', 'sync_state.json'), 'utf8'))
    const now: Record<string, string> = {[GUID_A]: VERSION_A, [GUID_B]: 'cccccccccccccccc'}
    for (let i = 0; i < 90; i++) {
      const guid = `guid${String(i).padStart(23, '0')}`
      const content = fn(`fn_many_${i}`, guid, 'x')
      fs.writeFileSync(path.join(dir, 'function', `fn_many_${i}.xs`), content)
      record.targets[0].files[`function/fn_many_${i}.xs`] = {key: `function:fn_many_${i}`, sha256: sha(content), version: VERSION_A}
      now[guid] = VERSION_A
    }

    fs.writeFileSync(path.join(dir, '.xano', 'sync_state.json'), JSON.stringify(record))
    serve(() => json({guid_map: []}), {now})
    const result = await push('--force', '--sync')
    expect(result.error).to.equal(undefined)
    expect(imports()[0].url.searchParams.get('base')).to.equal(`${GUID_B}:${VERSION_B}`)
  })

  it('records the version the push answered for the file it sent, and keeps the others', async () => {
    serve(() => json({guid_map: [{guid: GUID_B, name: 'fn_b', type: 'function'}], versions: {[GUID_B]: 'aaaaaaaaaaaaaaaa'}}))
    await push('--force')
    const {files} = record().targets[0]
    expect(files['function/fn_b.xs'].version).to.equal('aaaaaaaaaaaaaaaa')
    expect(files['function/fn_a.xs'].version).to.equal(VERSION_A)
  })

  it('drops the recorded version of a sent file when the push answered none (an older instance)', async () => {
    serve(() => json({guid_map: [{guid: GUID_B, name: 'fn_b', type: 'function'}]}))
    await push('--force')
    expect(record().targets[0].files['function/fn_b.xs']).to.not.have.property('version')
  })

  it('stops and names each conflict when the server refuses a stale base', async () => {
    const payload = {code: 'push_conflict', conflicts: [{guid: GUID_B, name: 'fn_b', reason: 'changed', type: 'function'}]}
    serve(() => json({code: 'ERROR_CODE_BAD_REQUEST', message: 'Push refused', payload}, 400))
    const result = await push('--force')
    expect(result.error?.oclif?.exit).to.equal(1)
    expect(result.error?.message).to.include('Nothing was imported').and.include('function fn_b (function/fn_b.xs): changed on the server since your last pull')
    expect(result.error?.message).to.include('-e "function/fn_b.xs"').and.include('--overwrite').and.include('rewrites every file')
  })

  it('stops at the preview too, before any import', async () => {
    const payload = {code: 'push_conflict', conflicts: [{guid: GUID_B, name: 'fn_b', reason: 'deleted', type: 'function'}]}
    serve(() => json({message: 'Push refused', payload}, 400))
    const result = await push('--dry-run')
    expect(result.error?.message).to.include('function fn_b (function/fn_b.xs): deleted on the server')
    expect(imports()).to.have.length(0)
  })

  it('--overwrite sends no base and every changed file, as before', async () => {
    serve(() => json({guid_map: []}))
    const result = await push('--force', '--overwrite')
    expect(result.error).to.equal(undefined)
    const [call] = imports()
    expect(call.url.searchParams.has('base')).to.equal(false)
    expect(call.body).to.include('fn_a').and.include('AI_EDIT_B')
  })

  it('sends nothing when no file was edited since the last pull', async () => {
    fs.writeFileSync(path.join(dir, 'function', 'fn_b.xs'), fn('fn_b', GUID_B, 'original_b'))
    serve(() => json({guid_map: []}))
    const result = await push('--force')
    expect(result.error).to.equal(undefined)
    expect(imports()).to.have.length(0)
  })

  it('keeps the recorded versions when a preview finds nothing to push and rewrites the record', async () => {
    // --env turns the record baseline off, so every file goes to the preview, and none is sent.
    serve(() => json({operations: [], summary: {function: {created: 0, deleted: 0, truncated: 0, unchanged: 2, updated: 0}}}))
    const result = await push('--env')
    expect(result.stdout + result.stderr).to.include('No changes to push.')
    const {files} = record().targets[0]
    expect(files['function/fn_a.xs'].version).to.equal(VERSION_A)
    expect(files['function/fn_b.xs'].version).to.equal(VERSION_B)
  })

  it('the preview gets the base of every document it compares', async () => {
    // --env turns the record baseline off, so both files go to the preview.
    serve(() => json({operations: [], summary: {function: {created: 0, deleted: 0, truncated: 0, unchanged: 2, updated: 0}}}))
    await push('--dry-run', '--env')
    const preview = fixture.calls.find((call) => call.url.pathname.endsWith('/multidoc/dry-run'))
    expect(preview?.url.searchParams.get('base')?.split(',').sort()).to.deep.equal([`${GUID_A}:${VERSION_A}`, `${GUID_B}:${VERSION_B}`].sort())
  })

  it('refuses before sending a push whose versions do not fit one request, rather than pushing unchecked', async () => {
    const record = JSON.parse(fs.readFileSync(path.join(dir, '.xano', 'sync_state.json'), 'utf8'))
    for (let i = 0; i < 90; i++) {
      const guid = `guid${String(i).padStart(23, '0')}`
      const content = fn(`fn_many_${i}`, guid, 'x')
      fs.writeFileSync(path.join(dir, 'function', `fn_many_${i}.xs`), content)
      record.targets[0].files[`function/fn_many_${i}.xs`] = {key: `function:fn_many_${i}`, sha256: sha(content), version: VERSION_A}
    }

    fs.writeFileSync(path.join(dir, '.xano', 'sync_state.json'), JSON.stringify(record))
    // Every object moved on the server: all 90 unedited files are stale and need checking.
    serve(() => json({guid_map: []}), {now: {}})
    const result = await push('--force', '--sync')
    expect(result.error?.message).to.include('cannot be checked for conflicts').and.include('--overwrite')
    expect(imports()).to.have.length(0)
  })

  it('warns when the record cannot be matched to the workspace, instead of pushing unchecked in silence', async () => {
    fixture.route((url) => (url.pathname.endsWith('/workspace/1') ? json({message: 'nope'}, 500) : json({guid_map: []})))
    const result = await push('--force')
    expect(result.stderr).to.include('not checked for conflicts')
    expect(imports()[0]?.url.searchParams.has('base')).to.equal(false)
  })

  it('warns that a push from a directory with no record (a git checkout, CI) is not checked for conflicts (DEV-11005)', async () => {
    fs.rmSync(path.join(dir, '.xano'), {force: true, recursive: true})
    serve(() => json({operations: [{action: 'update', name: 'fn_b', type: 'function'}], summary: {function: {created: 0, deleted: 0, truncated: 0, unchanged: 1, updated: 1}}}))
    const result = await push('--dry-run')
    expect(oneLine(result.stderr)).to.include('not checked for conflicts').and.include('.xano/sync_state.json')
    const preview = fixture.calls.find((call) => call.url.pathname.endsWith('/multidoc/dry-run'))
    expect(preview?.url.searchParams.has('base')).to.equal(false)
  })

  it('warns when the record has no entry for this workspace and branch (DEV-11005)', async () => {
    const other = record()
    ;(other.targets[0] as unknown as {branch_created_at: string}).branch_created_at = 'another-branch'
    fs.writeFileSync(path.join(dir, '.xano', 'sync_state.json'), JSON.stringify(other))
    serve(() => json({guid_map: []}))
    const result = await push('--force')
    expect(oneLine(result.stderr)).to.include('not checked for conflicts')
    expect(imports()[0]?.url.searchParams.has('base')).to.equal(false)
  })

  it('warns under --fast too when there is no record: the export comparison sends no base (DEV-11005)', async () => {
    fs.rmSync(path.join(dir, '.xano'), {force: true, recursive: true})
    serve((url) => (url.pathname.endsWith('/multidoc') && !url.pathname.includes('dry-run') && url.searchParams.size === 0 ? new Response('', {status: 200}) : json({guid_map: []})))
    const result = await push('--force', '--fast')
    expect(oneLine(result.stderr)).to.include('not checked for conflicts')
    expect(imports().every((call) => !call.url.searchParams.has('base'))).to.equal(true)
  })

  it('does not warn under --overwrite, which says the push is meant to be unchecked (DEV-11005)', async () => {
    fs.rmSync(path.join(dir, '.xano'), {force: true, recursive: true})
    serve(() => json({guid_map: []}))
    const result = await push('--force', '--overwrite')
    expect(result.error).to.equal(undefined)
    expect(oneLine(result.stderr)).to.not.include('not checked for conflicts')
  })

  it('a plain pull (no flag) records each file\'s version, read before the export', async () => {
    const out = fs.mkdtempSync(path.join(fixture.directory, 'pull-'))
    fixture.route((url) => {
      if (url.pathname.endsWith('/workspace/1')) return json({created_at: 'w-created', id: 1})
      if (url.pathname.endsWith('/workspace/1/branch')) return json([{created_at: 'b-created', label: 'feature', live: false}, {created_at: 'l', label: 'v1', live: true}])
      if (url.pathname.endsWith('/multidoc/versions')) return json({draft: false, objects: [{guid: GUID_A, name: 'fn_a', type: 'function', version: VERSION_A}]})
      if (url.pathname.endsWith('/multidoc')) return new Response(fn('fn_a', GUID_A, 'original_a'), {status: 200})
      if (url.pathname.endsWith('/knowledge/sync')) return json([])
      return json({}, 404)
    })
    const result = await runCommand(['workspace', 'pull', '-d', out], fixture.config)
    expect(result.error).to.equal(undefined)
    const paths = fixture.calls.map((call) => call.url.pathname)
    expect(paths.indexOf('/api:meta/workspace/1/multidoc/versions')).to.be.lessThan(paths.indexOf('/api:meta/workspace/1/multidoc'))
    const {files} = JSON.parse(fs.readFileSync(path.join(out, '.xano', 'sync_state.json'), 'utf8')).targets[0]
    expect(Object.values(files).map((entry) => (entry as {version?: string}).version)).to.deep.equal([VERSION_A])
  })
})
