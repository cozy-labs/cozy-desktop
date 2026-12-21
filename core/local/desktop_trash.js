/** The hidden directory keeping documents the OS could not trash.
 *
 * @module core/local/desktop_trash
 * @flow
 */

const path = require('path')

const { logger } = require('../utils/logger')

const log = logger({
  component: 'DesktopTrash'
})

/** Permanently delete the whole content of the desktop trash.
 *
 * The directory itself is kept, as a document could be moved to it at the same
 * time.
 */
async function empty(trashPath /*: string */) /*: Promise<void> */ {
  await deleteEntries(trashPath, await list(trashPath))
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
  empty
}
