import {expect} from 'chai'
import * as fs from 'node:fs'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import Pull, {syncStateAction} from '../../../src/commands/workspace/pull/index.js'

describe('workspace pull --sync-state', () => {
  it('writes .xano/sync_state.json by default (DEV-9027), and --no-sync-state is accepted', () => {
    expect(Pull.flags['sync-state'].default).to.equal(undefined)
    expect(Pull.flags['sync-state'].allowNo).to.equal(true)
  })

  it('writes by default and skips with --no-sync-state when the file is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'xano-pull-sync-'))
    try {
      expect(syncStateAction(undefined, dir, false)).to.equal('write')
      expect(syncStateAction(false, dir, false)).to.equal('skip')
      expect(syncStateAction(undefined, dir, true)).to.equal('skip')
      expect(syncStateAction(true, dir, true)).to.equal('draft')
    } finally {
      fs.rmSync(dir, {force: true, recursive: true})
    }
  })

  describe('syncStateAction', () => {
    let dir: string

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'xano-pull-sync-'))
    })

    afterEach(() => {
      fs.rmSync(dir, {force: true, recursive: true})
    })

    it('skips when the flag is off and the file is missing', () => {
      expect(syncStateAction(false, dir, false)).to.equal('skip')
    })

    it('writes when the flag is on and the file is missing', () => {
      expect(syncStateAction(true, dir, false)).to.equal('write')
    })

    it('writes when the flag is off and the file exists', () => {
      fs.mkdirSync(join(dir, '.xano'))
      fs.writeFileSync(join(dir, '.xano', 'sync_state.json'), '{}')
      expect(syncStateAction(false, dir, false)).to.equal('write')
    })

    it('writes when the flag is on and the file exists', () => {
      fs.mkdirSync(join(dir, '.xano'))
      fs.writeFileSync(join(dir, '.xano', 'sync_state.json'), '{}')
      expect(syncStateAction(true, dir, false)).to.equal('write')
    })

    it('refuses to write for --draft when the flag is on', () => {
      expect(syncStateAction(true, dir, true)).to.equal('draft')
    })

    it('leaves an existing record alone, silently, for a --draft pull that did not ask for one', () => {
      fs.mkdirSync(join(dir, '.xano'))
      fs.writeFileSync(join(dir, '.xano', 'sync_state.json'), '{}')
      expect(syncStateAction(false, dir, true)).to.equal('skip')
      expect(syncStateAction(undefined, dir, true)).to.equal('skip')
    })

    it('stays silent for --draft when there is nothing to write', () => {
      expect(syncStateAction(false, dir, true)).to.equal('skip')
    })
  })
})
