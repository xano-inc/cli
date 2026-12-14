import BaseCommand from './base-command.js'

/**
 * Base class for the `sandbox *` commands, which are deprecated in favour of
 * the `ephemeral *` commands. They are hidden from help but still run as
 * before; each run first prints a deprecation notice to stderr.
 *
 * A command with a direct ephemeral equivalent names it in
 * `deprecationOptions.to` (e.g. `'ephemeral push'`); the notice then points
 * there. Without one, the notice points at the ephemeral topic.
 */
export default abstract class SandboxCommand extends BaseCommand {
  static override hidden = true
  static override state = 'deprecated'

  protected override warnIfCommandDeprecated(): void {
    this.warn(sandboxDeprecationMessage(this.id ?? '', this.ctor.deprecationOptions?.to))
  }
}

export function sandboxDeprecationMessage(commandId: string, to?: string): string {
  const name = `xano ${commandId.replaceAll(':', ' ')}`
  const next = to
    ? `Use "xano ${to}" instead.`
    : 'Use the ephemeral commands instead; run "xano ephemeral --help" to see them.'
  return `"${name}" is deprecated and will be removed in a future release. ${next}`
}
