/* @flow */
/* eslint-env mocha */

const os = require('os')
const path = require('path')

const fse = require('fs-extra')
const should = require('should')

const { findNote } = require('../../../core/utils/notes')

describe('utils/notes findNote()', () => {
  let syncPath

  beforeEach('create sync dir', async () => {
    syncPath = await fse.mkdtemp(path.join(os.tmpdir(), 'cozy-notes-'))
  })
  afterEach('remove sync dir', () => fse.remove(syncPath))

  // A directory exists but cannot be read as a file, so the read stream of the
  // archive emits an 'error' event, like a file that vanishes or gets locked
  // after the existence check would.
  it('rejects with the note error and empty content when the archive cannot be read', async () => {
    const filePath = path.join(syncPath, 'Unreadable.cozy-note')
    await fse.ensureDir(filePath)
    const context = {
      config: { syncPath, cozyUrl: 'http://cozy.localhost' },
      pouch: { byLocalPath: async () => null },
      remote: {}
    }

    const err = await findNote(filePath, context).then(
      () => null,
      err => err
    )

    should(err).have.properties({
      code: 'CozyDocumentMissingError',
      content: ''
    })
  })
})
