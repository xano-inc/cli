import {Config} from '@oclif/core'
import {expect} from 'chai'
import {execFileSync} from 'node:child_process'
import * as fs from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'

import GitPull, {buildCloneArgs} from '../../../../../src/commands/workspace/git/pull/index.js'

function git(dir: string, ...args: string[]): void {
  execFileSync('git', ['-C', dir, '-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], {stdio: 'pipe'})
}

// DEV-10580: `workspace git pull` ran `git clone` and `tar` through a shell, so a pasted repo link or
// ref could run commands. These cases run the real git and tar against local repositories only.
describe('workspace git pull', () => {
  const ENV_KEYS = ['GIT_ALLOW_PROTOCOL', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GITHUB_TOKEN', 'PATH', 'TMPDIR']
  const cwd = process.cwd()
  const savedFetch = globalThis.fetch
  let savedEnv: Record<string, string | undefined>
  let sandbox: string
  let logs: string[]

  const marker = (name: string) => path.join(sandbox, name)

  function pull(flags: Record<string, unknown>): Promise<void> {
    const command = Object.assign(new GitPull([], {version: '0.0.0'} as Config), {
      log: (message: string) => logs.push(message),
      parse: async () => ({flags: {directory: path.join(sandbox, 'out'), verbose: false, ...flags}}),
    })
    return command.run()
  }

  /** The pull's error message, or undefined when it succeeded. */
  async function attempt(flags: Record<string, unknown>): Promise<string | undefined> {
    try {
      await pull(flags)
    } catch (error) {
      return (error as Error).message
    }
  }

  const injected = (name = 'PWNED') => fs.existsSync(path.join(sandbox, name))

  /** A local repository whose `main` holds function/hello.xs and whose `release` holds function/shipped.xs. */
  function makeRepo(): string {
    const dir = path.join(sandbox, 'origin')
    fs.mkdirSync(path.join(dir, 'function'), {recursive: true})
    execFileSync('git', ['init', '-q', '-b', 'main', dir], {stdio: 'pipe'})
    fs.writeFileSync(path.join(dir, 'function', 'hello.xs'), 'function hello {\n}\n')
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'main')
    git(dir, 'checkout', '-q', '-b', 'release')
    fs.rmSync(path.join(dir, 'function', 'hello.xs'))
    fs.writeFileSync(path.join(dir, 'function', 'shipped.xs'), 'function shipped {\n}\n')
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'release')
    git(dir, 'checkout', '-q', 'main')
    return dir
  }

  const pulled = () => fs.readdirSync(path.join(sandbox, 'out', 'function'))

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
    for (const key of ENV_KEYS) delete process.env[key]
    // Every network transport fails at once: a case that reaches one is only checking for side effects.
    process.env.GIT_ALLOW_PROTOCOL = 'file'
    sandbox = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'xano-git-pull-test-')))
    logs = []
    // A payload with a relative marker (no `/` fits in a URL segment) would land here
    process.chdir(sandbox)
  })

  afterEach(() => {
    process.chdir(cwd)
    globalThis.fetch = savedFetch
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }

    fs.rmSync(sandbox, {force: true, recursive: true})
  })

  describe('buildCloneArgs', () => {
    it('passes the ref attached to --branch and the URL and target after --', () => {
      expect(buildCloneArgs('https://gitlab.com/o/r.git', 'main', '/tmp/x/repo')).to.deep.equal([
        '-c', 'protocol.ext.allow=never', 'clone', '--depth', '1', '--branch=main', '--', 'https://gitlab.com/o/r.git', '/tmp/x/repo',
      ])
    })

    it('leaves no way for a URL or ref starting with - to be read as an option', () => {
      const args = buildCloneArgs('--upload-pack=touch /tmp/pwned', '-c core.sshCommand=touch /tmp/pwned', '/tmp/x/repo')
      expect(args).to.deep.equal([
        '-c', 'protocol.ext.allow=never', 'clone', '--depth', '1', '--branch=-c core.sshCommand=touch /tmp/pwned',
        '--', '--upload-pack=touch /tmp/pwned', '/tmp/x/repo',
      ])
    })

    it('omits --branch when no ref is given', () => {
      expect(buildCloneArgs('git@example.com:o/r.git', '', '/t')).to.deep.equal([
        '-c', 'protocol.ext.allow=never', 'clone', '--depth', '1', '--', 'git@example.com:o/r.git', '/t',
      ])
    })
  })

  describe('git clone', () => {
    it('pulls from a local repository path', async () => {
      const repo = makeRepo()
      await pull({repo})
      expect(pulled()).to.deep.equal(['hello.xs'])
      expect(fs.readFileSync(path.join(sandbox, 'out', 'function', 'hello.xs'), 'utf8')).to.equal('function hello {\n}')
      expect(logs.join('\n')).to.contain('Pulled 1 documents')
    })

    it('pulls the --branch ref from a file:// URL', async () => {
      const repo = makeRepo()
      await pull({branch: 'release', repo: `file://${repo}`})
      expect(pulled()).to.deep.equal(['shipped.xs'])
    })

    for (const [shape, payload] of [
      ['semicolon', (repo: string, m: string) => `${repo};touch ${m}`],
      ['$()', (repo: string, m: string) => `${repo}$(touch ${m})`],
      ['backticks', (repo: string, m: string) => `${repo}\`touch ${m}\``],
      ['pipe', (repo: string, m: string) => `${repo}|touch ${m}`],
      ['ampersand', (repo: string, m: string) => `${repo}&touch ${m}`],
      // Break out of a quoted argument, so quoting the values in a shell command is no fix either
      ['double quotes', (repo: string, m: string) => `${repo}";touch ${m};"`],
      ['single quotes', (repo: string, m: string) => `${repo}';touch ${m};'`],
    ] as const) {
      it(`never runs a command injected into the repo URL (${shape})`, async () => {
        const repo = makeRepo()
        const message = await attempt({repo: payload(repo, marker('PWNED'))})
        expect(injected(), 'the injected command ran').to.equal(false)
        expect(message).to.contain('Failed to clone repository')
      })
    }

    it('never runs a command injected into --branch', async () => {
      const repo = makeRepo()
      const message = await attempt({branch: `main;touch ${marker('PWNED')}`, repo})
      expect(injected(), 'the injected command ran').to.equal(false)
      expect(message).to.contain('Failed to clone repository')
    })

    it('never runs a command injected into a GitLab /-/tree/<ref>/ segment', async () => {
      const message = await attempt({repo: "https://gitlab.com/owner/repo/-/tree/main;touch$IFS'PWNED'/path"})
      expect(injected(), 'the injected command ran').to.equal(false)
      expect(message).to.contain('Failed to clone repository')
    })

    it('refuses an ext:: URL even when the local git config allows that transport', async () => {
      delete process.env.GIT_ALLOW_PROTOCOL
      Object.assign(process.env, {GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'protocol.ext.allow', GIT_CONFIG_VALUE_0: 'always'})
      const message = await attempt({repo: `ext::sh -c touch% ${marker('PWNED')}`})
      expect(injected(), 'the ext:: command ran').to.equal(false)
      expect(message).to.contain('Failed to clone repository')
    })

    it('reads a ref starting with - as a ref, not an option', async () => {
      const repo = makeRepo()
      const message = await attempt({branch: '--upload-pack=touch', repo})
      expect(message).to.contain('Failed to clone repository').and.to.contain('--upload-pack=touch not found')
    })

    for (const token of ['glpat-SECRET123', 'se@cr:et/1']) {
      it(`keeps the token out of a clone failure message (${token})`, async () => {
        const message = await attempt({repo: 'https://example.invalid/owner/repo.git', token})
        expect(message).to.contain('Failed to clone repository').and.to.contain('https://example.invalid/owner/repo.git')
        expect(message).not.to.contain(token)
        expect(message).not.to.contain(encodeURIComponent(token))
      })
    }

    it('masks the token where git itself prints the URL', async () => {
      // Stands in for git answering a server that asks for a password, with the message git prints
      // (`fatal: could not read Password for 'https://<token>@gitlab.com': terminal prompts disabled`)
      const bin = path.join(sandbox, 'bin')
      fs.mkdirSync(bin)
      fs.writeFileSync(
        path.join(bin, 'git'),
        '#!/bin/sh\nfor a in "$@"; do case "$a" in https://*) echo "fatal: could not read Password for \'$(echo "$a" | cut -d/ -f1-3)\': terminal prompts disabled" >&2 ;; esac; done\nexit 128\n',
        {mode: 0o755},
      )
      process.env.PATH = `${bin}${path.delimiter}${savedEnv.PATH}`
      const message = await attempt({repo: 'https://gitlab.com/owner/repo.git', token: 'glpat-SECRET123'})
      expect(message).to.contain("could not read Password for 'https://***@gitlab.com'")
      expect(message).not.to.contain('glpat-SECRET123')
    })
  })

  describe('GitHub tarball', () => {
    it('extracts without a shell and pulls the same files', async () => {
      // GitHub tarballs hold one root directory named owner-repo-sha
      const source = path.join(sandbox, 'src')
      fs.mkdirSync(path.join(source, 'owner-repo-abc123', 'function'), {recursive: true})
      fs.writeFileSync(path.join(source, 'owner-repo-abc123', 'function', 'hello.xs'), 'function hello {\n}\n')
      const tarball = path.join(sandbox, 'repo.tar.gz')
      execFileSync('tar', ['czf', tarball, '-C', source, 'owner-repo-abc123'])
      const requested: string[] = []
      globalThis.fetch = (async (url: string) => {
        requested.push(url)
        return new Response(fs.readFileSync(tarball))
      }) as typeof fetch

      // A shell would expand this inside the double-quoted tar archive path
      const temp = path.join(sandbox, 'tmp $(touch PWNED)')
      fs.mkdirSync(temp)
      process.env.TMPDIR = temp

      const failure = await attempt({repo: 'https://github.com/owner/repo/tree/main'})
      expect(injected(), 'the shell expanded the archive path').to.equal(false)
      expect(failure).to.equal(undefined)
      expect(requested).to.deep.equal(['https://api.github.com/repos/owner/repo/tarball/main'])
      expect(pulled()).to.deep.equal(['hello.xs'])
    })
  })
})
