import {expect} from 'chai'

import {buildBase, pushConflictMessage, selectBase} from '../../src/utils/object-versions.js'

describe('push conflict check helpers (DEV-9027)', () => {
  const a = {content: 'function fn_a {\n  guid = "a"\n}', filePath: '/d/function/fn_a.xs'}
  const b = {content: 'function fn_b {\n  guid = "b"\n}', filePath: '/d/function/fn_b.xs'}

  const recorded = {
    'function/fn_a.xs': {key: 'function:fn_a', sha256: 'x', version: '0123456789abcdef'},
    'function/fn_b.xs': {key: 'function:fn_b', sha256: 'x', version: 'fedcba9876543210'},
  }
  const entries = [{content: a.content, relPath: 'function/fn_a.xs'}, {content: b.content, relPath: 'function/fn_b.xs'}]
  const both = 'a:0123456789abcdef,b:fedcba9876543210'

  it('checks every recorded file it sends, moved on the server or not', () => {
    const current = new Map([['a', '0123456789abcdef'], ['b', 'fedcba9876543210']])
    expect(selectBase({budget: 1000, current, entries, recorded})).to.deep.equal({base: both, fits: true, moved: 0})
    expect(selectBase({budget: 1000, current: null, entries, recorded})).to.deep.equal({base: both, fits: true, moved: 2})
  })

  it('drops the objects that have not moved first when the pairs do not fit', () => {
    const current = new Map([['a', '0123456789abcdef'], ['b', '2222222222222222']])
    expect(selectBase({budget: 20, current, entries, recorded})).to.deep.equal({base: 'b:fedcba9876543210', fits: true, moved: 1})
  })

  it('does not fit when the moved objects alone do not fit', () => {
    expect(selectBase({budget: 20, current: null, entries, recorded}).fits).to.equal(false)
  })

  it('checks an object deleted on the server (absent from the versions)', () => {
    expect(selectBase({budget: 1000, current: new Map(), entries, recorded}).moved).to.equal(2)
  })

  it('builds base only for files with a guid and a recorded version', () => {
    const recorded = {'function/fn_a.xs': {key: 'function:fn_a', sha256: 'x', version: '0123456789abcdef'}, 'function/fn_b.xs': {key: 'function:fn_b', sha256: 'x'}}
    const {base, checked} = buildBase([{content: a.content, relPath: 'function/fn_a.xs'}, {content: b.content, relPath: 'function/fn_b.xs'}, {content: 'function fn_c {\n}', relPath: 'function/fn_c.xs'}], recorded)
    expect(base).to.equal('a:0123456789abcdef')
    expect(checked).to.equal(1)
  })

  it('reads no other refusal as a conflict', () => {
    expect(pushConflictMessage({code: 'policy_gate'})).to.equal(null)
    expect(pushConflictMessage({})).to.equal(null)
  })
})
