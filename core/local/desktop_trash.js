/** The hidden directory keeping documents the OS could not trash.
 *
 * @module core/local/desktop_trash
 * @flow
 */

const path = require('path')

const { validName } = require('../utils/fs')
const { logger } = require('../utils/logger')

/*::
import type { Config } from '../config'
*/

const log = logger({
  component: 'DesktopTrash'
})

const DAY = 24 * 60 * 60 * 1000
const AUTO_PURGE_INTERVAL = DAY
const RETENTION = 30 * DAY

// e.g. 2026-12-21T10_01_03.332Z-eU31xR
const ENTRY_REGEXP = /^(\d{4}-\d{2}-\d{2}T\d{2})_(\d{2})_(\d{2}\.\d{3}Z)-\w{6}$/

/** Prefix of the directory created for a document trashed at the given date.
 *
 * It must be completed by `mkdtemp`.
 */
function entryPrefix(date /*: Date */) /*: string */ {
  return `${validName(date.toISOString())}-`
}

// Returns `NaN` when the entry was not created by us
function trashedAt(name /*: string */) /*: number */ {
  const [, hours, minutes, seconds] = name.match(ENTRY_REGEXP) || []
  return Date.parse(`${hours}:${minutes}:${seconds}`)
}

/** Permanently delete the whole content of the desktop trash.
 *
 * The directory itself is kept, as a document could be moved to it at the same
 * time.
 */
async function empty(trashPath /*: string */) /*: Promise<void> */ {
  await deleteEntries(trashPath, await list(trashPath))
}

/** Permanently delete the documents trashed more than 30 days ago. */
async function purge(
  trashPath /*: string */,
  now /*: Date */ = new Date()
) /*: Promise<void> */ {
  const names = await list(trashPath)
  await deleteEntries(
    trashPath,
    names.filter(name => now.getTime() - trashedAt(name) > RETENTION)
  )
}

/** Purge the desktop trash if the user asked for it.
 *
 * It never rejects, as this must not prevent the synchronization.
 */
async function autoPurge(config /*: Config */) /*: Promise<void> */ {
  if (!config.autoPurgeDesktopTrash) return

  try {
    await purge(config.trashPath)
  } catch (err) {
    log.error('Could not purge the desktop trash', { err, sentry: true })
  }
}

async function list(trashPath /*: string */) /*: Promise<string[]> */ {
  const fs = originalFs()

  try {
    // Never delete the content of another directory through a link
    const stats = await fs.lstat(trashPath)
    if (!stats.isDirectory()) {
      throw new Error(`Desktop trash is not a directory: ${trashPath}`)
    }
    return await fs.readdir(trashPath)
  } catch (err) {
    if (err.code === 'ENOENT') return []
    throw err
  }
}

// Try to delete every entry before throwing the first error
async function deleteEntries(
  trashPath /*: string */,
  names /*: string[] */
) /*: Promise<void> */ {
  const fs = originalFs()
  const errors = []

  for (const name of names) {
    const fullpath = path.join(trashPath, name)
    try {
      await fs.rm(fullpath, { recursive: true, force: true })
    } catch (err) {
      log.error('Could not delete from the desktop trash', {
        path: fullpath,
        err,
        sentry: true
      })
      errors.push(err)
    }
  }

  if (errors.length > 0) throw errors[0]
}

// Electron's `fs` sees `.asar` archives as directories and fails to delete
// them.
// XXX: Required here since this module only exists within Electron.
function originalFs() {
  // $FlowFixMe `original-fs` is provided by Electron
  return require('original-fs').promises // eslint-disable-line node/no-missing-require
}

module.exports = {
  AUTO_PURGE_INTERVAL,
  autoPurge,
  empty,
  entryPrefix,
  purge
}
