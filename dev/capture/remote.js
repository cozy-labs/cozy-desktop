/** Capture remote changes to be replayed in test scenarios.
 *
 * @module dev/capture/remote
 * @flow
 */

const path = require('path')

const Promise = require('bluebird')
const fse = require('fs-extra')
const _ = require('lodash')

const { Pouch } = require('../../core/pouch')
const { RemoteCozy } = require('../../core/remote/cozy')
const timestamp = require('../../core/utils/timestamp')
const TestHelpers = require('../../test/support/helpers')
const configHelpers = require('../../test/support/helpers/config')

/*::
import type { FullRemoteFile, RemoteDir } from '../../core/remote/document'
import type { RemoteTree } from '../../test/support/helpers/remote'
import type { TestHelpers as Helpers } from '../../test/support/helpers'
*/

// eslint-disable-next-line no-console,no-unused-vars
const debug = process.env.TESTDEBUG != null ? console.log : (...args) => {}

const createInitialTree = async function(
  scenario /*: * */,
  helpers /*: Helpers */
) {
  if (!scenario.init) return

  const { builders } = helpers.remote
  const remoteDocs /*: RemoteTree */ = {}
  const remoteDocsToTrash /*: Array<FullRemoteFile|RemoteDir> */ = []

  debug('[init]')
  for (const initDoc of scenario.init) {
    const remotePath = '/' + _.trimEnd(initDoc.path, '/')
    const remoteName = path.posix.basename(remotePath)
    const remoteParent =
      remoteDocs[path.posix.dirname(remotePath)] ||
      (await helpers.remote.getRootDir())
    const updatedAt = new Date()

    if (initDoc.path.endsWith('/')) {
      debug('- create dir', remotePath)
      const remoteDir = await builders
        .remoteDir()
        .inDir(remoteParent)
        .name(remoteName)
        .createdAt(...timestamp.spread(updatedAt))
        .updatedAt(...timestamp.spread(updatedAt))
        .create()
      remoteDocs[remotePath] = remoteDir

      if (initDoc.trashed) {
        remoteDocsToTrash.push(remoteDir)
      } else {
        await builders
          .metadir()
          .fromRemote(remoteDir)
          .ino(initDoc.ino)
          .upToDate()
          .create()
      }
    } else {
      debug('- create_file', remotePath)
      const remoteFile = await builders
        .remoteFile()
        .inDir(remoteParent)
        .name(remoteName)
        .data(initDoc.content || 'whatever')
        .executable(false)
        .createdAt(...timestamp.spread(updatedAt))
        .updatedAt(...timestamp.spread(updatedAt))
        .create()
      remoteDocs[remotePath] = remoteFile

      if (initDoc.trashed) {
        remoteDocsToTrash.push(remoteFile)
      } else {
        await builders
          .metafile()
          .fromRemote(remoteFile)
          .ino(initDoc.ino)
          .upToDate()
          .create()
      }
    }
  }

  for (const remoteDoc of remoteDocsToTrash) {
    debug(`- trashing remote ${remoteDoc.type}: ${remoteDoc.path}`)
    try {
      await helpers.remote.trashById(remoteDoc._id)
    } catch (err) {
      if (err.status === 400) continue
      throw err
    }
  }
}

const runActions = (scenario /*: * */, helpers /*: Helpers */) => {
  debug('[actions]')
  // The documents of a received drive are changed on the instance of its owner
  const { locate } = helpers.drives

  return Promise.each(scenario.actions, async action => {
    const now = new Date().toISOString()

    switch (action.type) {
      case 'mkdir':
        debug('- mkdir', action.path)
        {
          const { side, path: remotePath } = locate(action.path)
          return side.createDirectoryByPath(remotePath, {
            lastModifiedDate: now
          })
        }

      case 'create_file':
        debug('- create_file', action.path)
        {
          const { side, path: remotePath } = locate(action.path)
          const parentDir = await side.byPath(path.posix.dirname(remotePath))
          return side.createFile(
            path.posix.basename(action.path),
            action.content || 'whatever',
            {
              dirId: parentDir._id,
              contentType: 'text/plain',
              lastModifiedDate: now
            }
          )
        }

      case 'update_file':
        debug('- update_file', action.path)
        {
          const { side, path: remotePath } = locate(action.path)
          const remoteFile = await side.byPath(remotePath)
          return side.updateFileById(remoteFile._id, action.content, {
            name: remoteFile.name,
            contentType: 'text/plain',
            lastModifiedDate: now
          })
        }

      case 'trash':
        debug('- trash', action.path)
        {
          const { side, path: remotePath } = locate(action.path)
          const remoteDoc = await side.byPath(remotePath)
          return side.trashById(remoteDoc._id)
        }

      case 'delete':
        debug('- delete', action.path)
        {
          const { side, path: remotePath } = locate(action.path)
          const remoteDoc = await side.byPath(remotePath)
          if (!remoteDoc.trashed) await side.trashById(remoteDoc._id)
          return side.destroyById(remoteDoc._id)
        }

      case 'restore':
        debug('- restore .cozy_trash/', action.pathInTrash)
        {
          const remoteDoc = await helpers.remote.byPath(
            `/.cozy_trash/${action.pathInTrash}`
          )
          return helpers.remote.restoreById(remoteDoc._id)
        }

      case 'mv':
        debug('- mv', action.src, action.dst)
        {
          if (action.merge)
            throw new Error('Move.merge not implemented on remote')
          const src = locate(action.src)
          const dst = locate(action.dst)
          if (src.side !== dst.side) {
            throw new Error(
              `Cannot move ${action.src} to ${action.dst}: ` +
                'a document cannot be moved between two instances'
            )
          }
          const { side } = src
          let opts = {}
          try {
            if (path.posix.dirname(src.path) != path.posix.dirname(dst.path)) {
              const newParent = await side.byPath(path.posix.dirname(dst.path))
              opts.dir_id = newParent._id
            }
            if (
              path.posix.basename(src.path) != path.posix.basename(dst.path)
            ) {
              opts.name = path.posix.basename(dst.path)
            }
            const remoteDoc = await side.byPath(src.path)
            return await side.updateAttributesById(remoteDoc._id, opts)
          } catch (err) {
            if (err.status === 409) {
              // Remove conflicting doc
              const remoteOverwriten = await side.byPath(dst.path)
              await side.destroyById(remoteOverwriten._id)

              // Retry move
              const remoteDoc = await side.byPath(src.path)
              return await side.updateAttributesById(remoteDoc._id, opts)
            } else {
              throw err
            }
          }
        }

      case 'wait':
        debug('- wait', action.ms)
        // FIXME: No need to wait on remote?
        return Promise.delay(action.ms)

      default:
        return Promise.reject(
          new Error(
            `Unknown action ${action.type} for scenario ${scenario.name}`
          )
        )
    }
  })
}

const setupConfig = () => {
  const context = {}
  configHelpers.createConfig.call(context)
  configHelpers.registerClient.call(context)
  const { config } = context
  return config
}

const setupPouch = async (config /*: * */) => {
  const pouch = new Pouch(config)
  await pouch.addAllViews()
  return pouch
}

const captureScenario = async (scenario /*: * */) => {
  if (
    (scenario.platforms && !scenario.platforms.includes(process.platform)) ||
    (scenario.side && scenario.side !== 'remote') ||
    // Their changes are made on two instances
    scenario.drives
  ) {
    return
  }

  // Setup
  const config = setupConfig()
  const pouch = await setupPouch(config)
  const helpers = TestHelpers.init({ config, pouch })

  await helpers.clean()
  await createInitialTree(scenario, helpers)

  const remoteCozy = new RemoteCozy(config)
  const { last_seq } = await remoteCozy.changes()

  // Run
  await runActions(scenario, helpers)

  // Capture
  const { docs } = await await remoteCozy.changes(last_seq)
  const json = JSON.stringify(docs, null, 2)
  const changesFile = scenario.path.replace(
    /scenario\.js/,
    path.join('remote', 'changes.json')
  )
  await fse.outputFile(changesFile, json)

  return path.basename(changesFile)
}

module.exports = {
  name: 'remote',
  createInitialTree,
  runActions,
  captureScenario
}
