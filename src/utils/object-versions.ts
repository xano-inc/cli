/**
 * Optimistic concurrency for `workspace push` (DEV-9027).
 *
 * `pull` (and every push that keeps `.xano/sync_state.json`) records the server's version of each
 * object it wrote. A push sends those versions back as `base` (`<guid>:<version>,...`), and the
 * server refuses it (400, payload code `push_conflict`) when one of those objects changed on the
 * server since: a UI user's edit, or another tool's push. `--overwrite` sends no base.
 */
import {type SyncFileEntry, VERSION_PATTERN} from './sync-state.js'

export const PUSH_CONFLICT_CODE = 'push_conflict'

/**
 * Ceiling for the `base` query parameter. It travels in the request line with every other push
 * parameter (protect_guids among them, up to 4000), which must fit one 8k nginx buffer.
 */
export const BASE_MAX_CHARS = 3500

const GUID_PATTERN = /guid\s*=\s*(["'])([^"']*)\1/

export function guidOfContent(content: string): string | undefined {
  const guid = GUID_PATTERN.exec(content)?.[2]
  return guid && /^[\w=-]+$/.test(guid) ? guid : undefined
}

/**
 * The `base` parameter for the documents a push sends: each one whose file carries a guid and has
 * a recorded version. Documents without either (a new file, a record from an older CLI) are not
 * checked.
 */
export function buildBase(
  entries: Array<{content: string; relPath: string}>,
  recorded: Record<string, SyncFileEntry> | undefined,
): {base: string; checked: number} {
  if (!recorded) return {base: '', checked: 0}
  const pairs: string[] = []
  for (const {content, relPath} of entries) {
    const version = recorded[relPath]?.version
    const guid = guidOfContent(content)
    if (guid && version && VERSION_PATTERN.test(version)) pairs.push(`${guid}:${version}`)
  }

  return {base: pairs.join(','), checked: pairs.length}
}

/**
 * The base a push sends (DEV-9027): every file it sends that has a recorded version is checked. An
 * object can only conflict if its server version moved since the record, so when the pairs do not
 * fit one request (`budget` characters) the ones that have not moved (`current`, read right before
 * the push) are dropped first; the push is refused (`fits: false`) only when the moved ones alone do
 * not fit. `current` null (an older instance, a failed read) treats every file as moved.
 *
 * A preview never clears a file (red-team pass 3): its analysis is more lenient than the import's
 * (it ignores some table view changes), so a file it calls unchanged can still overwrite a change.
 * A file that already matches the server (a teammate's change that came in through git) is
 * therefore refused like any stale file; leave it out with -e, or pull.
 */
export function selectBase(input: {
  budget: number
  current: Map<string, string> | null
  entries: Array<{content: string; relPath: string}>
  recorded: Record<string, SyncFileEntry> | undefined
}): {base: string; fits: boolean; moved: number} {
  const {budget, current, entries, recorded} = input
  const moved: string[] = []
  const unmoved: string[] = []
  for (const {content, relPath} of entries) {
    const entry = recorded?.[relPath]
    const guid = guidOfContent(content)
    if (!guid || !entry?.version || !VERSION_PATTERN.test(entry.version)) continue
    const pair = `${guid}:${entry.version}`
    if (current && current.get(guid) === entry.version) unmoved.push(pair)
    else moved.push(pair)
  }

  const all = [...moved, ...unmoved].join(',')
  if (all.length <= budget) return {base: all, fits: true, moved: moved.length}
  const onlyMoved = moved.join(',')
  return {base: onlyMoved, fits: onlyMoved.length <= budget, moved: moved.length}
}

export interface ObjectVersionsResponse {
  objects?: Array<{guid?: unknown; version?: unknown}>
}

/** guid => version from a `multidoc/versions` answer. */
export function versionsByGuid(response: null | ObjectVersionsResponse | undefined): Map<string, string> {
  const out = new Map<string, string>()
  for (const object of response?.objects ?? []) {
    if (typeof object?.guid === 'string' && typeof object?.version === 'string' && VERSION_PATTERN.test(object.version)) {
      out.set(object.guid, object.version)
    }
  }

  return out
}

interface PushConflict {
  guid?: unknown
  name?: unknown
  reason?: unknown
  type?: unknown
}

/**
 * The message for a `push_conflict` refusal, or null for any other answer. Each conflict names its
 * local file when `fileForGuid` finds it. The advice never says to pull first without a warning:
 * `pull` rewrites every file in the directory, unpushed edits included.
 */
export function pushConflictMessage(payload: unknown, fileForGuid?: (guid: string) => string | undefined): null | string {
  const refusal = payload as undefined | {code?: unknown; conflicts?: unknown}
  if (refusal?.code !== PUSH_CONFLICT_CODE) return null
  const conflicts = Array.isArray(refusal.conflicts) ? (refusal.conflicts as PushConflict[]) : []
  const files: string[] = []
  const lines = conflicts.slice(0, 50).map((conflict) => {
    const what = conflict.reason === 'deleted' ? 'deleted on the server' : 'changed on the server'
    const file = typeof conflict.guid === 'string' ? fileForGuid?.(conflict.guid) : undefined
    if (file) files.push(file)
    return `  ${String(conflict.type ?? 'object')} ${String(conflict.name ?? conflict.guid ?? '')}${file ? ` (${file})` : ''}: ${what} since your last pull`
  })
  if (conflicts.length > 50) lines.push(`  ... and ${conflicts.length - 50} more`)
  const exclude = files.map((file) => `-e "${file}"`).join(' ')

  return [
    `Push refused: ${conflicts.length === 1 ? 'an object' : `${conflicts.length} objects`} you are pushing changed on the server since this directory last pulled or pushed it. Nothing was imported.`,
    ...lines,
    `To push your other changes, leave ${files.length === 1 ? 'it' : 'them'} out${exclude ? ` (${exclude})` : ' with -e'}. To replace the server version, push again with --overwrite.`,
    'To take the server version, save your local edits first (commit them): `xano workspace pull` rewrites every file in the directory.',
  ].join('\n')
}
