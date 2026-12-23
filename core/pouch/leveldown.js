/** LevelDB backend for PouchDB, resilient to files locked by other processes.
 *
 * LevelDB locks, creates, renames and deletes files when it opens or destroys a
 * database. Windows can deny it while another process (e.g. an antivirus) holds
 * one of these files open and LevelDB does not retry.
 *
 * Operations requested on the database in the meantime are queued by PouchDB.
 *
 * @module core/pouch/leveldown
 * @flow
 */

const LevelDOWN = require('leveldown')

const { logger } = require('../utils/logger')

/*::
type Callback = (?Error) => void
*/

const log = logger({
  component: 'Pouch'
})

const RETRY_DELAYS = [100, 200, 400, 800, 1600]

// We can't tell locked files from other IO errors: the reason of the failure is
// translated to the system's language.
const isIOError = (err /*: Error */) /*: boolean */ =>
  /^IO error: /.test(err.message)

function retryOnIOError(
  name /*: string */,
  operation /*: (Callback) => void */,
  callback /*: Callback */
) {
  const attempt = (retries /*: number */) => {
    operation(err => {
      if (!err || !isIOError(err) || retries >= RETRY_DELAYS.length) {
        return callback(err)
      }

      log.warn(`could not ${name} database. Retrying...`, { err, retries })
      setTimeout(() => attempt(retries + 1), RETRY_DELAYS[retries])
    })
  }
  attempt(0)
}

class RetryingLevelDOWN extends LevelDOWN {
  // Override of the method called by `abstract-leveldown` to open the database
  _open(options /*: Object */, callback /*: Callback */) {
    retryOnIOError('open', cb => super._open(options, cb), callback)
  }
}

// PouchDB calls its backend without `new`, which classes do not support.
// It also uses the function's name to identify the backend.
function retryingLevelDOWN(location /*: string */) {
  return new RetryingLevelDOWN(location)
}

// Without it, PouchDB would silently leave the files of destroyed databases
retryingLevelDOWN.destroy = (
  location /*: string */,
  callback /*: Callback */
) => {
  retryOnIOError('destroy', cb => LevelDOWN.destroy(location, cb), callback)
}

module.exports = {
  RETRY_DELAYS,
  retryingLevelDOWN
}
