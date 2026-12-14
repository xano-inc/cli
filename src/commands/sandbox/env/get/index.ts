import {Flags} from '@oclif/core'

import SandboxCommand from '../../../../sandbox-command.js'

export default class SandboxEnvGet extends SandboxCommand {
  static description = 'Get a single environment variable for a sandbox environment'
  static examples = [
    `$ xano sandbox env get --name DATABASE_URL
postgres://localhost:5432/mydb
`,
    `$ xano sandbox env get --name DATABASE_URL -o json`,
  ]
  static override flags = {
    ...SandboxCommand.baseFlags,
    name: Flags.string({
      char: 'n',
      description: 'Environment variable name',
      required: true,
    }),
    output: Flags.string({
      char: 'o',
      default: 'summary',
      description: 'Output format',
      options: ['summary', 'json'],
      required: false,
    }),
  }

  async run(): Promise<void> {
    const {flags} = await this.parse(SandboxEnvGet)
    const {profile} = this.resolveProfile(flags)

    const envName = flags.name
    const apiUrl = `${profile.instance_origin}/api:meta/sandbox/env/${envName}`

    try {
      const response = await this.verboseFetch(
        apiUrl,
        {
          headers: {
            accept: 'application/json',
            Authorization: `Bearer ${profile.access_token}`,
          },
          method: 'GET',
        },
        flags.verbose,
        profile.access_token,
      )

      if (!response.ok) {
        const message = await this.parseApiError(response, 'API request failed')
        this.error(message)
      }

      const envVar = (await response.json()) as null | {name: string; value: string}

      if (flags.output === 'json') {
        this.log(JSON.stringify(envVar, null, 2))
      } else if (envVar) {
        this.log(envVar.value)
      } else {
        this.log(`Environment variable '${envName}' not found for sandbox environment`)
      }
    } catch (error) {
      if (error instanceof Error && 'oclif' in error) throw error
      if (error instanceof Error) {
        this.error(`Failed to get sandbox environment variable: ${error.message}`)
      } else {
        this.error(`Failed to get sandbox environment variable: ${String(error)}`)
      }
    }
  }
}
