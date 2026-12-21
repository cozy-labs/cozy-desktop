/* eslint-env mocha */
/* @flow */

/** Cleanup the remote instance once and for all.
 *
 * When creating an instance, `cozy-stack` automatically creates two folders:
 * `/Administrative/` and `/Photos/`. We want to delete these as their presence
 * can lead to content mismatch in certain circumstances.
 *
 * An interrupted run can also leave shared drives behind, so the peer is
 * cleaned up as well.
 */

const configHelpers = require('../helpers/config')
const { DriveTestHelpers } = require('../helpers/drives')
const { RemoteTestHelpers } = require('../helpers/remote')

before(configHelpers.createConfig)
before(configHelpers.registerClient)
before(async function() {
  const helpers = new RemoteTestHelpers(this)
  if (DriveTestHelpers.hasPeer()) {
    await new DriveTestHelpers(helpers, this).peer.clean()
  }
  await helpers.clean()
})
