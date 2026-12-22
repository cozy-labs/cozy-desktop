/* @flow */

const path = require('path')

const autoBind = require('auto-bind')
const _ = require('lodash')

const { COZY_PEER_STACK_TOKEN, COZY_PEER_URL } = require('./cozy')
const { RemoteTestHelpers } = require('./remote')

/*::
import type { Config } from '../../../core/config'
import type { RemoteOptions } from '../../../core/remote'

export type TestInstance = 'peer' | 'user'
export type DriveAccess = 'read-write' | 'read-only'
// What each instance the drive is shared with can do
export type DriveRecipients = {|
  +peer?: DriveAccess,
  +user?: DriveAccess,
|}

export type DriveOptions = {
  +name: string,
  +owner: TestInstance,
  +recipients: DriveRecipients,
}

export type TestDrive = {
  id: string,
  name: string,
  owner: TestInstance,
  recipients: DriveRecipients,
  root: string,
}

export type DocLocation = {|
  side: RemoteTestHelpers,
  path: string,
  received: boolean,
|}
*/

// Where the user finds the drives shared with them
const RECEIVED_DRIVES_DIR = 'Sharings'

// Created on both instances by `test/setup-peer.sh`, for the other instance
const RECIPIENT_CONTACT_ID = 'desktop-tests-recipient'

const otherInstance = (instance /*: TestInstance */) /*: TestInstance */ =>
  instance === 'peer' ? 'user' : 'peer'

// Each instance has the other one as its only contact
const recipientAccess = (
  { name, owner, recipients } /*: DriveOptions */
) /*: DriveAccess */ => {
  const recipient = otherInstance(owner)
  const access = recipient === 'peer' ? recipients.peer : recipients.user
  if (!access || Object.keys(recipients).length > 1) {
    throw new Error(
      `Drive ${name} of the ${owner} can only be shared with the ${recipient}`
    )
  }
  return access
}

const ensurePeer = () => {
  if (COZY_PEER_STACK_TOKEN) return

  throw new Error(
    'COZY_PEER_STACK_TOKEN is missing. You can generate it by restarting ' +
      'the stack with `docker compose up -d` then running `yarn test:setup`.'
  )
}

// The setters of `Config` change the configuration of the test itself, hence
// the properties defined on top of it.
const peerConfig = (config /*: Config */) /*: Config */ =>
  Object.create(config, {
    cozyUrl: { value: COZY_PEER_URL },
    client: {
      value: {
        clientID: 'desktop',
        clientName: 'desktop',
        softwareID: 'cozy-desktop',
        redirectURI: 'http://localhost/'
      }
    },
    oauthTokens: { value: { accessToken: COZY_PEER_STACK_TOKEN } },
    onTokenRefresh: { value: () => {} }
  })

/** Share drives between the synchronized instance, called the user, and a
 * second instance of the same stack, called the peer.
 *
 * For its owner, a drive is a regular folder at the root of the instance. Use
 * the helpers returned by `ownerOf()` to change its content.
 */
class DriveTestHelpers {
  /*::
  user: RemoteTestHelpers
  _options: RemoteOptions
  _peer: ?RemoteTestHelpers
  _drives: TestDrive[]
  */

  constructor(user /*: RemoteTestHelpers */, options /*: RemoteOptions */) {
    this.user = user
    this._options = options
    this._drives = []

    autoBind(this)
  }

  static hasPeer() /*: boolean */ {
    return !!COZY_PEER_STACK_TOKEN
  }

  // XXX: The peer has the same Pouch as the user, which is the one being
  // synchronized. Do not pull the changes of the peer.
  get peer() /*: RemoteTestHelpers */ {
    if (this._peer) return this._peer

    ensurePeer()

    const peer = new RemoteTestHelpers({
      ...this._options,
      config: peerConfig(this._options.config)
    })
    this._peer = peer
    return peer
  }

  // Destroying the root of a drive revokes it for its recipient as well.
  async clean() {
    this._drives = []
    if (this._peer) await this._peer.clean()
  }

  /** Find the instance and path of a document from its path on the user's disk.
   *
   * The documents of a received drive only exist on the instance of the peer.
   */
  locate(relpath /*: string */) /*: DocLocation */ {
    const remotePath = path.posix.join('/', _.trimEnd(relpath, '/'))
    const [, parent, name, ...rest] = remotePath.split('/')

    if (parent !== RECEIVED_DRIVES_DIR || this._drives.length === 0) {
      return { side: this.user, path: remotePath, received: false }
    }
    if (!this._drives.some(d => d.owner === 'peer' && d.name === name)) {
      throw new Error(`No received drive for path ${JSON.stringify(relpath)}`)
    }
    return {
      side: this.peer,
      path: path.posix.join('/', name, ...rest),
      received: true
    }
  }

  // The received drives, with the paths the user finds them at
  async receivedTree() /*: Promise<string[]> */ {
    const received = this._drives.filter(({ owner }) => owner === 'peer')
    if (received.length === 0) return []

    const peerTree = await this.peer.treeWithoutTrash()
    return [
      `${RECEIVED_DRIVES_DIR}/`,
      ...peerTree
        .filter(p => received.some(({ name }) => p.startsWith(`${name}/`)))
        .map(p => `${RECEIVED_DRIVES_DIR}/${p}`)
    ]
  }

  ownerOf({ owner } /*: { owner: TestInstance } */) /*: RemoteTestHelpers */ {
    return owner === 'peer' ? this.peer : this.user
  }

  recipientOf(
    { owner } /*: { owner: TestInstance } */
  ) /*: RemoteTestHelpers */ {
    return this.ownerOf({ owner: otherInstance(owner) })
  }

  async create(options /*: DriveOptions */) /*: Promise<TestDrive> */ {
    const drive = await this.share(options)
    await this.accept(drive)
    return drive
  }

  async share(options /*: DriveOptions */) /*: Promise<TestDrive> */ {
    const { name, owner, recipients } = options
    // Whoever the owner is: the user has no contact to invite without a peer
    ensurePeer()

    const access = recipientAccess(options)
    const relation =
      access === 'read-only' ? 'read_only_recipients' : 'recipients'
    const { data } = await this.ownerOf({ owner })
      .client.getStackClient()
      .fetchJSON('POST', '/sharings/drives', {
        data: {
          type: 'io.cozy.sharings',
          attributes: { name },
          relationships: {
            [relation]: {
              data: [{ id: RECIPIENT_CONTACT_ID, type: 'io.cozy.contacts' }]
            }
          }
        }
      })

    const drive = {
      id: data.id,
      name,
      owner,
      recipients,
      root: data.attributes.rules[0].values[0]
    }
    this._drives.push(drive)
    return drive
  }

  async accept(drive /*: TestDrive */) {
    try {
      await this.recipientOf(drive)
        .client.getStackClient()
        .fetchJSON('POST', `/sharings/drives/${drive.id}/accept`)
    } catch (err) {
      if (err.status !== 400 && err.status !== 404) throw err

      // The stack does not report the invitations it could not send
      throw new Error(
        `Drive ${drive.name} was not received by its recipient ` +
          `(${err.message}). Check that the stack resolves the domains of ` +
          'both instances and that they have each other as a contact: see ' +
          '`test/setup-peer.sh`.'
      )
    }
  }
}

module.exports = {
  DriveTestHelpers
}
