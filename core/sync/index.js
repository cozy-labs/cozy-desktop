/**
 * @module core/sync
 * @flow
 */

const { dirname, sep } = require('path')

const autoBind = require('auto-bind')
const Promise = require('bluebird')
const _ = require('lodash')

const { IncompatibleDocError } = require('../incompatibilities/platform')
const metadata = require('../metadata')
const { DependencyGraph } = require('./dependency_graph')
const syncErrors = require('./errors')
const remoteConstants = require('../remote/constants')
const remoteDocument = require('../remote/document')
const remoteErrors = require('../remote/errors')
const { otherSide } = require('../side')
const { LifeCycle } = require('../utils/lifecycle')
const { logger } = require('../utils/logger')
const { measureTime } = require('../utils/perfs')

/*::
import type EventEmitter from 'events'
import type { Ignore } from '../ignore'
import type { Local } from '../local'
import type { Pouch } from '../pouch'
import type { Remote } from '../remote'
import type { RemoteError } from '../remote/errors'
import type { SavedMetadata, MetadataLocalInfo, MetadataRemoteInfo } from '../metadata'
import type { SideName } from '../side'
import type { Writer } from '../writer'
import type { SyncError } from './errors'
import type { UserActionCommand, UserAlert } from '../syncstate'

export type PouchDBFeedData = {
  changes: {rev: string}[],
  doc: SavedMetadata,
  id: string,
  seq: number
};
export type SyncOperation =
  {| type: 'SKIP'|'NULL' |} |
  {|
    type: 'ADD'|'EDIT'|'DEL'|'MOVE',
    side: SideName
  |}
export type Change = PouchDBFeedData & { operation: SyncOperation };
*/

const log = logger({
  component: 'Sync'
})

const MAX_SYNC_RETRIES = 3

// Failed retries of a change rejected for an outdated remote revision before
// alerting the user. Retries are spaced by the remote watcher heartbeat so the
// remote watcher, which merges the newer revision, runs before the alert.
const NEEDS_REMOTE_MERGE_ALERT_ERRORS = 2

const isMarkedForDeletion = (doc /*: SavedMetadata */) => {
  // During a transition period, we'll need to consider both documents with the
  // deletion marker and documents which were deleted but not yet synced before
  // the application was updated and are thus completely _deleted from PouchDB.
  return doc.trashed || doc._deleted
}

// The stack only names the action refused by its antivirus in a free-form
// error detail: fall back on the change when it could not be read.
const antivirusDetails = (err /*: SyncError */, change /*: Change */) => {
  const { antivirus } = err
  return {
    action:
      (antivirus && antivirus.action) ||
      (isMarkedForDeletion(change.doc) ? 'delete' : 'download'),
    status: (antivirus && antivirus.status) || null,
    virusName: (antivirus && antivirus.virusName) || null
  }
}

const shouldAttemptRetry = (change /*: PouchDBFeedData */) => {
  // Don't retry more than MAX_SYNC_RETRIES for the same operation unless we're
  // running a test during which we don't want to wait for a retry.
  return (
    !process.env.SYNC_SHOULD_NOT_RETRY &&
    (!change.doc.errors || change.doc.errors < MAX_SYNC_RETRIES)
  )
}

const wasSkipped = (change /*: PouchDBFeedData */) => {
  return change.doc.skipped
}

// Skip codes whose dependants should be cascaded (fatal skips).
// Non-fatal skips (e.g. CONFLICTING_NAME, INVALID_METADATA,
// MISSING_DOCUMENT when marked for deletion) are auto-resolved by a
// future merge/re-scan: cascading them would leave dependants stuck.
const FATAL_SKIP_CODES = new Set([
  remoteErrors.MISSING_PARENT_CODE,
  syncErrors.SKIPPED_DEPENDENCY_CODE,
  syncErrors.USER_SKIPPED_CODE
])

const isFatalSkip = (skipped /*: ?string */) =>
  typeof skipped === 'string' && FATAL_SKIP_CODES.has(skipped)

// Returns the given side metadata of the given PouchDB record.
// It is meant to get the outdated side metadata of the record to compare it
// against the new metadata and decide which actions to take.
const outdatedMetadata = (
  doc /*: SavedMetadata */,
  sideName /*: SideName */
) /*: ?MetadataLocalInfo|?MetadataRemoteInfo */ =>
  sideName === 'remote'
    ? (doc.remote /*: MetadataRemoteInfo*/)
    : (doc.local /*: MetadataLocalInfo*/)

// Find out which operation should be propagated based on hints saved in the
// changed PouchDB record.
// The operation will be used to build the changes dependency tree.
const detectOperation = async (
  change /*: PouchDBFeedData */,
  sync /*: Sync */
) /*: Promise<SyncOperation> */ => {
  const outdatedSide = sync.selectSide(change)
  if (!outdatedSide) {
    return { type: 'SKIP' }
  }

  const { doc } = change

  if (metadata.shouldIgnore(doc, sync.ignore)) {
    return { type: 'SKIP' }
  } else if (!metadata.wasSynced(doc) && isMarkedForDeletion(doc)) {
    return { type: 'SKIP' }
  } else if (doc.moveFrom != null) {
    const from = (doc.moveFrom /*: SavedMetadata */)

    if (from.incompatibilities && outdatedSide.name === 'local') {
      return { type: 'ADD', side: outdatedSide.name }
    } else {
      return { type: 'MOVE', side: outdatedSide.name } // XXX: can be move with update but we don't care for now
    }
  } else if (isMarkedForDeletion(doc)) {
    return { type: 'DEL', side: outdatedSide.name }
  } else if (!metadata.wasSynced(doc)) {
    return { type: 'ADD', side: outdatedSide.name }
  } else {
    try {
      const outdated = outdatedMetadata(doc, outdatedSide.name)
      if (outdated) {
        if (
          outdatedSide.name === 'local' &&
          metadata.equivalentLocal(outdated, doc)
        ) {
          return { type: 'NULL' }
        } else if (
          outdatedSide.name === 'remote' &&
          metadata.equivalentRemote(outdated, doc)
        ) {
          return { type: 'NULL' }
        } else {
          // We take as granted that doc and old have the same doc type (i.e.
          // file or folder).
          return { type: 'EDIT', side: outdatedSide.name }
        }
      } else {
        return { type: 'ADD', side: outdatedSide.name }
      }
    } catch (err) {
      return { type: 'EDIT', side: outdatedSide.name }
    }
  }
}

// Compare 2 Changes to determine which one should be propagated first.
// It is the kind of function that could be passed to `Array.sort()`. It should
// return:
// - a negative value when the first Change argument should be propagated
//   before the second Change argument
// - a positive value when the second Change should be propagated before the
//   first one
// - 0 when the order of the Changes should be kept
const A_FIRST = -1
const B_FIRST = 1
const KEEP_ORDER = 0
const compareChanges = (
  { operation: opA, doc: docA } /*: Change */,
  { operation: opB, doc: docB } /*: Change */
) => {
  // Operations on different sides don't have dependencies for now. This will
  // probably be revisited in the future.
  // SKIP and NULL operations don't have a side since we only update the PouchDB
  // record and thus don't have dependencies.
  if (opA.side != null && opB.side != null && opA.side === opB.side) {
    if (opA.type === opB.type) {
      // Handle same operation parent change before child changes
      if (docB.path.startsWith(docA.path + sep)) return A_FIRST
      else if (docA.path.startsWith(docB.path + sep)) return B_FIRST
    }

    if (opA.type === 'DEL' && opB.type === 'MOVE') {
      const moveFromB = docB.moveFrom
      if (moveFromB != null) {
        // Handle parent deletion after child move outside of parent
        if (
          moveFromB.path.startsWith(docA.path + sep) &&
          !docB.path.startsWith(docA.path + sep)
        ) {
          return B_FIRST
        }
        // Handle child deletion before parent move
        if (
          metadata.isFolder(docB) &&
          docA.path.startsWith(moveFromB.path + sep)
        ) {
          return A_FIRST
        }
      }
    }
    if (opB.type === 'DEL' && opA.type === 'MOVE') {
      const moveFromA = docA.moveFrom
      if (moveFromA != null) {
        // Handle parent deletion after child move outside of parent
        if (
          moveFromA.path.startsWith(docB.path + sep) &&
          !docA.path.startsWith(docB.path + sep)
        )
          return A_FIRST
        // Handle child deletion before parent move
        if (
          metadata.isFolder(docA) &&
          docB.path.startsWith(moveFromA.path + sep)
        ) {
          return B_FIRST
        }
      }
    }

    if (opA.type === 'ADD' && opB.type === 'MOVE' && docB.moveFrom != null) {
      // Handle replacement after move
      if (docA.path === docB.moveFrom.path) return B_FIRST
      // Handle child addtion after parent move
      if (docA.path.startsWith(docB.path + sep)) return B_FIRST
      // Handle move to dir after dir addition
      if (docB.path.startsWith(docA.path + sep)) return A_FIRST
    }
    if (opB.type === 'ADD' && opA.type === 'MOVE' && docA.moveFrom != null) {
      // Handle replacement after move
      if (docB.path === docA.moveFrom.path) return A_FIRST
      // Handle child addtion after parent move
      if (docB.path.startsWith(docA.path + sep)) return A_FIRST
      // Handle move to dir after dir addition
      if (docA.path.startsWith(docB.path + sep)) return B_FIRST
    }
    if (
      opA.type === 'MOVE' &&
      opB.type === 'MOVE' &&
      docA.moveFrom != null &&
      docB.moveFrom != null
    ) {
      // Handle chained rename: A frees the path B will take (e.g. i->i*
      // must happen before j->i so the destination path is free).
      if (docB.path === docA.moveFrom.path) return A_FIRST
      if (docA.path === docB.moveFrom.path) return B_FIRST
    }
  }

  return KEEP_ORDER
}

// Save the given changes' PouchDB records without making any modifications to
// them so their associated sequence number in PouchDB's changesfeed is
// increased.
const rescheduleChanges = async (
  changes /*: Change[] */,
  { pouch } /*: Sync */
) /*: Promise<void> */ => {
  log.debug('rescheduling changes with low sequence numbers')
  await pouch.bulkDocs(changes.map(c => c.doc))
}

// Sync listens to PouchDB about the metadata changes, and calls local and
// remote sides to apply the changes on the filesystem and remote CouchDB
// respectively.
class Sync {
  /*::
  changes: any
  events: EventEmitter
  ignore: Ignore
  local: Local
  pouch: Pouch
  remote: Remote
  lifecycle: LifeCycle
  retryInterval: ?IntervalID
  currentChangesToApply: Change[]
  _blockedCauses: Map<string, {| err: RemoteError |} | {| err: SyncError, change: Change |}>
  _skippedChangeAlerts: Map<string, {| err: SyncError, seq: number |}>
  */

  constructor(
    pouch /*: Pouch */,
    local /*: Local */,
    remote /*: Remote */,
    ignore /*: Ignore */,
    events /*: EventEmitter */
  ) {
    this.pouch = pouch
    this.local = local
    this.remote = remote
    this.ignore = ignore
    this.events = events
    this.local.other = this.remote
    this.remote.other = this.local
    this.lifecycle = new LifeCycle(log)
    this.currentChangesToApply = []

    // Used only when the synchronization of a change failed and blocks
    this.retryInterval = null

    // Registry of currently blocking sync errors, keyed by doc id (or `remote:${code}`)
    this._blockedCauses = new Map()

    // User alerts of skipped changes, keyed by doc id, removed when a later
    // change of the doc is applied or when the doc is erased
    this._skippedChangeAlerts = new Map()

    autoBind(this)
  }

  // Start to synchronize the Twake Workplace with the local filesystem
  // First, start metadata synchronization in pouch, with the watchers
  // Then, when a stable state is reached, start applying changes from pouch
  async start() /*: Promise<void> */ {
    if (this.lifecycle.willStop()) {
      await this.lifecycle.stopped()
    } else {
      return
    }

    try {
      this.lifecycle.begin('start')
    } catch (err) {
      return
    }

    this.events.on('user-action-command', this._onUserActionCommand)
    this.events.once('power-suspend', this.suspend)

    // Errors emitted while the watchers are starting (e.g. revoked OAuth
    // client) will not be thrown and thus not handled if these listeners are
    // not attached before starting the watchers.
    // This results in the Sync starting without both watchers.
    this.remote.watcher.onError(err => {
      this.blockSyncFor({ err })
    })
    this.remote.watcher.onSuccess(() => {
      this.resolveRemoteCauses()
    })
    this.remote.watcher.onFatal(err => {
      this.fatal(err)
    })
    this.local.watcher.onFatal(err => {
      this.fatal(err)
    })

    try {
      await this.local.start()
      await this.remote.start()
    } catch (err) {
      return this.fatal(err)
    }

    this.lifecycle.end('start')

    await this.runSyncLoop()
  }

  async resume() {
    log.info('resuming synchronization')

    try {
      this.lifecycle.begin('start')
    } catch (err) {
      return
    }

    this.events.on('user-action-command', this._onUserActionCommand)
    this.events.once('power-suspend', this.suspend)

    this.lifecycle.unblock()
    this.local.resume()
    this.remote.resume()
    this.lifecycle.end('start')

    await this.runSyncLoop()
  }

  suspend() {
    log.info('suspending synchronization')

    this.events.off('user-action-command', this._onUserActionCommand)
    this.events.once('power-resume', this.resume)

    try {
      this.lifecycle.begin('stop')
    } catch (err) {
      return
    }

    this.local.suspend()
    this.remote.suspend()
    clearInterval(this.retryInterval)
    this.retryInterval = null
    this.lifecycle.unblock()
    this.lifecycle.end('stop')
  }

  // Stop the synchronization
  async stop() /*: Promise<void> */ {
    // In case an interval timer was started, we clear it to make sure it won't
    // trigger actions after Sync was stopped.
    // This is especially useful in tests.
    clearInterval(this.retryInterval)

    this.events.off('user-action-command', this._onUserActionCommand)
    this.events.off('power-resume', this.resume)
    this.events.off('power-suspend', this.suspend)

    if (this.lifecycle.willStart()) {
      await this.lifecycle.started()
    } else {
      return
    }

    try {
      this.lifecycle.begin('stop')
    } catch (err) {
      return
    }

    await Promise.all([this.local.stop(), this.remote.stop()])
    clearInterval(this.retryInterval)
    this.retryInterval = null
    this.lifecycle.unblock()
    this.lifecycle.end('stop')
  }

  async started() {
    await this.lifecycle.started()
  }

  async stopped() {
    await this.lifecycle.stopped()
  }

  // Manually force a full synchronization
  async forceSync() {
    await this.stop()
    await this.start()
  }

  fatal(err /*: Error */) {
    log.fatal(`Sync fatal: ${err.message}`, { err, sentry: true })

    if (this.lifecycle.willStart()) {
      // The start phase needs to be ended before calling stop() or we won't be
      // able to stop Sync as it waits for Sync to be fully started but this
      // might never happen since we got a fatal error.
      this.lifecycle.end('start')
    }

    this.events.emit('Sync:fatal', err)
    return this.stop()
  }

  async runSyncLoop() {
    try {
      while (!this.lifecycle.willStop()) {
        await this.lifecycle.ready()

        const seq = await this.pouch.getLocalSeq()
        const change = await this.waitForChangeAfter(seq)
        if (change == null) continue

        await this.sync()
      }
    } catch (err) {
      await this.fatal(err)
    }
  }

  async hasChangesToSync() {
    const seq = await this.pouch.getLocalSeq()

    const opts = {
      ...this.baseChangeOptions(seq),
      include_docs: true,
      limit: null
    }

    return new Promise((resolve, reject) => {
      let feedObserver
      let onWillStop
      const done = (result, err) => {
        if (feedObserver) feedObserver.cancel()
        if (onWillStop) this.lifecycle.off('will-stop', onWillStop)
        if (err) reject(err)
        else resolve(result)
      }
      onWillStop = () => done(false)
      this.lifecycle.once('will-stop', onWillStop)

      feedObserver = this.pouch.db
        .changes(opts)
        .on('change', ({ doc }) => {
          if (this._isChangeToSync(doc)) done(true)
        })
        .on('error', err => done(false, err))
        .on('complete', () => done(false))
    })
  }

  // Read-only predicate: true if the document needs to be synchronized.
  // Shared between getNextChanges (which advances setLocalSeq on skipped
  // docs) and hasChangesToSync (which must not have side effects).
  _isChangeToSync(doc /*: SavedMetadata */) /*: boolean */ {
    if (metadata.shouldIgnore(doc, this.ignore)) return false
    if (
      metadata.isUpToDate('local', doc) &&
      metadata.isUpToDate('remote', doc)
    ) {
      return false
    }
    return true
  }

  async sync() /*: Promise<*> */ {
    this.events.emit('sync-start')
    try {
      await this.syncBatch()
    } finally {
      this.events.emit('sync-end')
    }
  }

  // sync
  async syncBatch() /*: Promise<void> */ {
    if (this.lifecycle.willStop()) {
      return
    }

    await this.lifecycle.ready()

    const release = await this.pouch.lock(this)

    try {
      const seq = await this.pouch.getLocalSeq()
      const changes = await this.getNextChanges(seq)
      if (changes.length === 0) {
        log.info('No more metadata changes for now')
        return
      }

      const graph = new DependencyGraph(changes, {
        compare: compareChanges
      })
      this.currentChangesToApply = graph.toArray()

      // If a change is dependent on another change that was merged later (and
      // thus has a greater sequence number), we reschedule the dependent one
      // as it would otherwise be skipped once its dependency is applied and
      // the feed's sequence number is increased to the dependency's sequence
      // number.
      //
      // We also reschedule all following changes to grossly keep the order in
      // which "independent" changes were made.
      const reschedulingStart = this.currentChangesToApply.findIndex(
        // Find decreasing sequence
        (change, index, changes) => {
          return index > 0 ? change.seq < changes[index - 1].seq : false
        }
      )
      if (reschedulingStart > 0) {
        const changesToReschedule = this.currentChangesToApply.splice(
          reschedulingStart
        )
        await rescheduleChanges(changesToReschedule, this)
      }

      // We can now apply all changes that were not rescheduled.
      //
      // Each change is applied independently: a blocking error on one change
      // doesn't stop the whole batch. Independent changes after a failure are
      // still applied; only the dependants of the failed change are skipped
      // for this cycle (tracked via `blockedIds`).
      //
      // `localSeq` is frozen as soon as a failure happens so the failed change
      // re-enters the feed on the next cycle. Independent changes already
      // applied before the failure have advanced `localSeq` past their own
      // seq; those after the failure are applied but do not advance `localSeq`
      // (they'll be re-fetched as no-ops next cycle).
      const blockedIds = new Set()

      for (const change of this.currentChangesToApply) {
        if (wasSkipped(change)) {
          if (blockedIds.size === 0) {
            await this.pouch.setLocalSeq(change.seq)
          }
          blockedIds.add(change.id)
          this.resolveBlockingCause(change.id)
          continue
        }

        const prereqs = graph.directPrerequisites(change)
        if (prereqs.some(c => blockedIds.has(c.id))) {
          blockedIds.add(change.id)

          const skippedPrereq = prereqs.find(c => isFatalSkip(c.doc.skipped))
          if (skippedPrereq) {
            const err = syncErrors.skippedDependencyErr(
              change,
              skippedPrereq.doc.path
            )
            await this.skipChangeWithAlert(change, err)
          }
          continue
        }

        try {
          await this.apply(change)
          if (blockedIds.size === 0) {
            await this.pouch.setLocalSeq(change.seq)
          }
          this.resolveBlockingCause(change.id)
          this.resolveSkippedChangeAlert(change.id)
        } catch (err) {
          if (this.lifecycle.willStop()) return
          if (!(err instanceof syncErrors.SyncError)) throw err

          const result = await this.handleSyncError(err, change)
          if (result === 'fatal') return
          if (result === 'blocked' || result === 'skipped')
            blockedIds.add(change.id)
          if (
            (result === 'skipped' || result === 'recovered') &&
            blockedIds.size === 0
          ) {
            await this.pouch.setLocalSeq(change.seq)
          }
        }
      }

      if (this._blockedCauses.size > 0) {
        await this.scheduleRetry(Array.from(this._blockedCauses.values()))
      }
    } catch (err) {
      if (this.lifecycle.willStop()) return
      throw err
    } finally {
      release()
    }
  }

  async handleSyncError(
    err /*: SyncError */,
    change /*: Change */
  ) /*: Promise<'blocked' | 'skipped' | 'recovered' | 'fatal'> */ {
    const sideName = err.sideName || 'local'
    const {
      doc: { path }
    } = err

    if (
      [
        remoteErrors.INVALID_FOLDER_MOVE_CODE,
        remoteErrors.MISSING_DOCUMENT_CODE,
        remoteErrors.UNKNOWN_INVALID_DATA_ERROR_CODE,
        remoteErrors.UNKNOWN_REMOTE_ERROR_CODE
      ].includes(err.code)
    ) {
      log.error(`Sync error: ${err.message}`, {
        err,
        change,
        path,
        sentry: true
      })
    } else {
      log.warn(`Sync error: ${err.message}`, { err, change, path })
    }
    switch (err.code) {
      case remoteErrors.TWAKE_NOT_FOUND_CODE:
        this.fatal(err)
        return 'fatal'
      case syncErrors.EXCLUDED_DIR_CODE:
      case syncErrors.INCOMPATIBLE_DOC_CODE:
      case syncErrors.MISSING_PERMISSIONS_CODE:
      case syncErrors.NO_DISK_SPACE_CODE:
      case remoteErrors.FILE_TOO_LARGE_CODE:
      case remoteErrors.INVALID_FOLDER_MOVE_CODE:
      case remoteErrors.INVALID_NAME_CODE:
      case remoteErrors.NEEDS_REMOTE_MERGE_CODE:
      case remoteErrors.NO_COZY_SPACE_CODE:
      case remoteErrors.PATH_TOO_DEEP_CODE:
      case remoteErrors.REMOTE_MAINTENANCE_ERROR_CODE:
      case remoteErrors.UNKNOWN_INVALID_DATA_ERROR_CODE:
      case remoteErrors.UNKNOWN_REMOTE_ERROR_CODE:
      case remoteErrors.UNREACHABLE_COZY_CODE:
      case remoteErrors.USER_ACTION_REQUIRED_CODE:
        // We will keep retrying to apply the change until it's fixed or the
        // user contacts our support.
        // See `default` case for other blocking errors for which we'll stop
        // retrying after 3 failed attempts.
        await this.registerBlockingCause({ err, change })
        return 'blocked'
      case remoteErrors.CONFLICTING_NAME_CODE:
        if (metadata.isFolder(change.doc) && change.operation.type === 'ADD') {
          await this.skipChange(change, err) // XXX: both directories will be merged in the next merge cycle?!
          return 'skipped'
        } else {
          await syncErrors.createConflict({ err, change }, this)
          return 'recovered'
        }
      case remoteErrors.INVALID_METADATA_CODE:
        // Content has changed on disk the current change was merged. A new
        // sync attempt will be triggered by the new content merge.
        await this.skipChange(change, err)
        return 'skipped'
      case remoteErrors.ANTIVIRUS_BLOCKED_CODE:
        // The antivirus of the Twake Workplace refuses the action given the
        // scan status of the file. Retrying would not help: the next remote
        // revision of the file, e.g. with a new scan status, clears the skip.
        err.antivirus = antivirusDetails(err, change)
        await this.skipChangeWithAlert(change, err)
        return 'skipped'
      case remoteErrors.DOCUMENT_IN_TRASH_CODE:
        delete change.doc.moveFrom
        delete change.doc.overwrite

        // Go ahead and mark remote document as trashed
        change.doc.remote = remoteDocument.trashedDoc(change.doc.remote)

        await this.updateRevs(change.doc, sideName)
        return 'recovered'
      case remoteErrors.MISSING_DOCUMENT_CODE:
        if (shouldAttemptRetry(change)) {
          await this.registerBlockingCause({ err, change })
          return 'blocked'
        } else {
          if (isMarkedForDeletion(change.doc)) {
            await this.skipChange(change, err)
            return 'skipped'
          } else if (sideName === 'remote') {
            // FIXME: what about folder content?
            delete change.doc.moveFrom
            delete change.doc.overwrite
            delete change.doc.remote

            await this.doAdd(this.remote, change.doc)
            await this.updateRevs(change.doc, 'remote')
            return 'recovered'
          } else {
            await this.pouch.eraseDocument(change.doc)
            if (change.doc.docType === metadata.FILE) {
              this.events.emit('delete-file', change.doc)
            }
            return 'recovered'
          }
        }
      case remoteErrors.MISSING_PARENT_CODE:
        /* When we fail to apply a change because its parent does not exist on
         * the Twake Workplace, it means we either:
         * 1. have another change to apply that will create that parent
         * 2. have not yet merged the remote change that removed that parent
         * 3. have failed to sync the creation of the parent and will never
         *    succeed because we abandoned in the past
         * 4. have failed to merge its remote deletion and will never succeed
         *    because we abandoned in the past
         */
        if (shouldAttemptRetry(change)) {
          // Solve 1. & 2.
          await this.registerBlockingCause({ err, change })
          return 'blocked'
        } else {
          log.error('Parent directory is missing on Twake Workplace', {
            path,
            err,
            change
          })
          const parent = await this.pouch.bySyncedPath(dirname(path))
          if (!parent) {
            // Solve 3.
            // This is a weird situation where we don't have a parent in
            // PouchDB. This should never be the case though.
            log.error(
              'Parent directory could not be found either on Twake Workplace or PouchDB. Abandoning.',
              { path, err, change, sentry: true }
            )
            await this.skipChange(change, err)
            return 'skipped'
          } else if (parent.remote) {
            // We're in a fishy situation where we have a folder whose synced
            // path is the parent path of our document but its remote path is
            // not and the synchronization did not change this.
            // The database is corrupted and should be cleaned up.
            log.error('Parent directory is desynchronized. Abandoning.', {
              path,
              err,
              change,
              sentry: true
            })
            await this.skipChange(change, err)
            return 'skipped'
          } else {
            // Solve 3. or 4.
            await this.remote.addFolderAsync(parent)
            return 'recovered'
          }
        }
      default:
        // Unknown error codes block sync indefinitely (rather than skipping
        // after MAX_SYNC_RETRIES) to surface unexpected failures as alerts.
        await this.registerBlockingCause({ err, change })
        return 'blocked'
    }
  }

  // We filter with the byPath view to reject design documents
  //
  // Note: it is difficult to pick only one change at a time because pouch can
  // emit several docs in a row, and `limit: 1` seems to be not effective!
  baseChangeOptions(seq /*: number */) /*: Object */ {
    return {
      limit: 1,
      since: seq,
      filter: '_view',
      view: 'byPath',
      return_docs: false
    }
  }

  // Wait until a change is emitted by PouchDB into its changesfeed (i.e. we've
  // merged some change on a document).
  async waitForChangeAfter(seq /*: number */) {
    log.trace('Waiting for changes since seq', { seq })
    const opts = this.baseChangeOptions(seq)
    opts.live = true
    return new Promise((resolve, reject) => {
      let feedObserver
      const done = (data, err) => {
        this.lifecycle.off('will-stop', done)

        if (feedObserver) {
          feedObserver.cancel()
        }

        if (err) {
          reject(err)
        } else if (data) {
          resolve(data)
        }
      }
      this.lifecycle.once('will-stop', done)

      feedObserver = this.pouch.db
        .changes(opts)
        .on('change', done)
        .on('error', err => {
          done(null, err)
        })
    })
  }

  async getNextChanges(seq /*: number */) /*: Promise<Change[]> */ {
    const stopMeasure = measureTime('Sync#getNextChanges')

    const pouchChanges = await new Promise((resolve, reject) => {
      let feedObserver
      const done = (data = [], err) => {
        this.lifecycle.off('will-stop', done)

        if (feedObserver) {
          feedObserver.cancel()
        }

        if (err) {
          reject(err)
        } else if (data) {
          resolve(data)
        }
      }
      this.lifecycle.once('will-stop', done)

      const pouchChanges = []

      const opts = {
        ...this.baseChangeOptions(seq),
        include_docs: true,
        limit: null
      }
      feedObserver = this.pouch.db
        .changes(opts)
        .on('change', data => {
          pouchChanges.push(data)
        })
        .on('error', err => {
          done(null, err)
        })
        .on('complete', data => {
          if (data.results == null || data.results.length === 0) {
            done(pouchChanges)
          }
        })
    })

    const changes = []
    for (const pouchChange of pouchChanges) {
      const { doc, seq } = pouchChange
      if (changes.length === 0 && !this._isChangeToSync(doc)) {
        if (!metadata.shouldIgnore(doc, this.ignore)) {
          log.info('up to date', { path: doc.path })
        }
        await this.pouch.setLocalSeq(seq)
      } else {
        const op = await detectOperation(pouchChange, this)
        pouchChange.operation = op
        changes.push(pouchChange)
      }
    }

    stopMeasure()
    return changes
  }

  // Wait for a change in PouchDB's changesfeed after the given sequence and
  // with the expected synced path.
  //
  // We should be careful to not hold a lock while we wait for this change and
  // that it will indeed be merged at some point or we will end up waiting
  // forever.
  async waitForNewChangeOn(seq /*: number */, expectedPath /*: string */) {
    log.debug('Waiting for new change to be merged', { path: expectedPath })

    return new Promise((resolve, reject) => {
      const opts = {
        live: true,
        limit: 1,
        since: seq,
        filter: '_view',
        view: 'byPath',
        return_docs: false,
        include_docs: true
      }

      let changesTimeout

      let feedObserver
      const done = err => {
        this.lifecycle.off('will-stop', done)

        if (feedObserver) {
          feedObserver.cancel()
        }

        if (changesTimeout) {
          clearTimeout(changesTimeout)
        }

        if (err) {
          reject(err)
        } else {
          resolve()
        }
      }
      this.lifecycle.once('will-stop', done)

      feedObserver = this.pouch.db
        .changes(opts)
        .on('change', ({ doc }) => {
          if (expectedPath.endsWith(sep)) {
            if (doc.path.startsWith(expectedPath)) {
              log.debug('New change merged', { path: expectedPath })
              done()
            }
          } else {
            if (doc.path === expectedPath) {
              log.debug('New change merged', { path: expectedPath })
              done()
            }
          }
        })
        .on('error', done)

      changesTimeout = setTimeout(() => {
        log.debug('No changes merged in 5 minutes. Moving on', {
          path: expectedPath
        })
        done()
      }, 5 * 60 * 1000)
    })
  }

  // Apply a change to both local and remote
  // At least one side should say it has already this change
  // In some cases, both sides have the change
  async apply(change /*: Change */) /*: Promise<void> */ {
    let stopMeasure = () => {}
    try {
      let { doc, seq } = change
      const { path } = doc
      const side = this.selectSide(change)

      if (metadata.shouldIgnore(doc, this.ignore)) {
        return
      }

      log.info(`Applying change ${seq}...`, { path, seq, doc })

      if (!side) {
        log.info('up to date', { path })
        return
      }

      if (!metadata.wasSynced(doc) && isMarkedForDeletion(doc)) {
        await this.pouch.eraseDocument(doc)
        if (doc.docType === metadata.FILE) {
          this.events.emit('delete-file', doc)
        }
        return
      }

      stopMeasure = measureTime('Sync#applyChange:' + side.name)

      try {
        await this.applyDoc(doc, side)
      } catch (err) {
        throw syncErrors.wrapError(err, side.name, change)
      }

      this.events.emit('sync-current', change.seq)

      log.trace(`Applied change on ${side.name} side`, { path, seq })

      // Clean up documents so that we don't mistakenly take action based on
      // previous changes and keep our Pouch documents as small as possible
      // and especially avoid deep nesting levels.
      if (doc.trashed) {
        await this.pouch.eraseDocument(doc)
        if (doc.docType === metadata.FILE) {
          this.events.emit('delete-file', doc)
        }
      } else {
        delete doc.moveFrom
        delete doc.overwrite
        // We also update the sides in case the document is not erased
        await this.updateRevs(doc, side.name)
      }
    } finally {
      stopMeasure()
    }
  }

  async applyDoc(
    doc /*: SavedMetadata */,
    side /*: Writer */
  ) /*: Promise<*> */ {
    if (doc.incompatibilities && side.name === 'local') {
      const was = doc.moveFrom
      if (was != null && was.incompatibilities == null) {
        // Move compatible -> incompatible
        if (!was.childMove) {
          log.warn(
            `Not syncing ${side.name} ${doc.docType} since new remote one is incompatible`,
            {
              path: doc.path,
              oldpath: was.path,
              incompatibilities: doc.incompatibilities
            }
          )
        }
      } else {
        log.warn(`Not syncing incompatible ${doc.docType}`, {
          path: doc.path,
          incompatibilities: doc.incompatibilities
        })
      }
      throw new IncompatibleDocError({ doc })
    } else if (
      doc.docType !== metadata.FILE &&
      doc.docType !== metadata.FOLDER
    ) {
      throw new Error(`Unknown docType: ${doc.docType}`)
    } else if (!metadata.wasSynced(doc) && isMarkedForDeletion(doc)) {
      // do nothing
    } else if (doc.moveFrom != null) {
      const from = (doc.moveFrom /*: SavedMetadata */)
      log.debug(`Applying ${doc.docType} change with moveFrom`, {
        path: doc.path
      })

      if (from.incompatibilities && side.name === 'local') {
        await this.doAdd(side, doc)
      } else if (from.childMove) {
        await this.doChildMove(side, doc, from)
      } else {
        if (from.moveFrom && from.moveFrom.childMove) {
          await this.doChildMove(side, from, from.moveFrom)
        }
        await this.doMove(side, doc, from)
      }
      if (
        doc.docType === metadata.FILE &&
        (!metadata.sameBinary(from, doc) ||
          (from.local.docType === metadata.FILE &&
            from.remote.type === remoteConstants.FILE_TYPE &&
            !metadata.sameBinary(from.local, from.remote)))
      ) {
        try {
          await this.doOverwrite(side, doc) // move & update
        } catch (err) {
          // the move succeeded, delete moveFrom and overwrite to avoid
          // re-applying these actions.
          delete doc.moveFrom
          delete doc.overwrite
          throw err
        }
      }
    } else if (isMarkedForDeletion(doc)) {
      log.debug(`Applying ${doc.docType} deletion`, { path: doc.path })
      await this.trashWithParentOrByItself(doc, side)
    } else if (!metadata.wasSynced(doc)) {
      log.debug(`Applying ${doc.docType} addition`, { path: doc.path })
      await this.doAdd(side, doc)
    } else {
      log.debug(`Applying else for ${doc.docType} change`, { path: doc.path })
      const outdated = outdatedMetadata(doc, side.name)
      if (outdated) {
        if (
          (side.name === 'local' && metadata.equivalentLocal(outdated, doc)) ||
          (side.name === 'remote' && metadata.equivalentRemote(outdated, doc))
        ) {
          log.debug('Ignoring timestamp-only change', { path: doc.path })
        } else if (metadata.isFolder(doc)) {
          await side.updateFolderAsync(doc)
        } else if (metadata.isFile(doc)) {
          if (metadata.sameBinary(outdated, doc)) {
            await side.updateFileMetadataAsync(doc)
          } else {
            await this.doOverwrite(side, doc)
          }
        }
      } else {
        // If we don't have an opposite side (i.e. old), then it's a creation
        // and it should have been dealt with by another conditionnal block.
        // This means we should never run this code block but we'll add it just
        // in case.
        log.debug(`Applying unexpected ${doc.docType} addition`, {
          path: doc.path,
          sentry: true
        })
        await this.doAdd(side, doc)
      }
    }
  }

  async doAdd(
    side /*: Writer */,
    doc /*: SavedMetadata */
  ) /*: Promise<void> */ {
    if (metadata.isFile(doc)) {
      this.events.emit('transfer-started', doc)
      try {
        await side.addFileAsync(doc, ({ transferred }) => {
          // XXX: progress will never be emitted when we copy the content from
          // an existing local file since we don't download anything.
          this.events.emit('transfer-progress', doc, { transferred })
        })
        this.events.emit('transfer-done', doc)
      } catch (err) {
        this.events.emit('transfer-failed', doc)
        throw err
      }
    } else {
      await side.addFolderAsync(doc)
    }
  }

  async doOverwrite(
    side /*: Writer */,
    doc /*: SavedMetadata */
  ) /*: Promise<void> */ {
    this.events.emit('transfer-started', doc)
    try {
      await side.overwriteFileAsync(doc, ({ transferred }) => {
        // XXX: progress will never be emitted when we copy the content from
        // an existing local file since we don't download anything.
        this.events.emit('transfer-progress', doc, { transferred })
      })
      this.events.emit('transfer-done', doc)
    } catch (err) {
      this.events.emit('transfer-failed', doc)
      throw err
    }
  }

  async doMove(
    side /*: Writer */,
    doc /*: SavedMetadata */,
    from /*: SavedMetadata */
  ) /*: Promise<void> */ {
    await side.moveAsync(doc, from)
    if (doc.docType === metadata.FILE) {
      this.events.emit('transfer-move', _.clone(doc), _.clone(from))
    }
  }

  async doChildMove(
    side /*: Writer */,
    doc /*: SavedMetadata */,
    from /*: SavedMetadata */
  ) /*: Promise<void> */ {
    const newParentPath = dirname(doc.path)
    const parent = await this.pouch.bySyncedPath(newParentPath)
    if (parent && parent.moveFrom) {
      // The parent move was not successfully synchronized yet (its `moveFrom`
      // is only cleared on sync success), so the child cannot be at its
      // destination path on the filesystem. We block until the parent move is
      // applied.
      // We don't compare paths here: with moveFrom chaining, the parent's
      // `moveFrom.path` can point to the original source rather than the
      // intermediate path, so a path match would be unreliable.
      throw new syncErrors.UnsyncedParentMoveError(parent)
    }

    await side.assignNewRemote(doc)
    if (doc.docType === metadata.FILE) {
      this.events.emit('transfer-move', _.clone(doc), _.clone(from))
    }
  }

  // Select which side will apply the change
  // It returns the side, its name, and also the last rev applied by this side
  selectSide(change /*: { doc: SavedMetadata } */) /*: ?Writer */ {
    const { doc } = change
    switch (metadata.outOfDateSide(doc)) {
      case 'local':
        return this.local
      case 'remote':
        return this.remote
      default:
        return null
    }
  }

  async registerBlockingCause(
    cause
    /*: {| err: RemoteError |} | {| err: SyncError, change: Change |} */
  ) {
    log.info('registering blocking cause for error', cause)

    const err = cause.err
    const change = cause.change ? cause.change : undefined

    const key = this._blockedCauseKey({
      docId: change && change.id,
      code: err.code
    })
    this._blockedCauses.set(key, cause)

    // In case the error comes from the RemoteWatcher and not a change
    // application, we stop the watcher to avoid more errors.
    // It will be started again with the next retry or if the user action is
    // skipped.
    if (err instanceof remoteErrors.RemoteError) {
      this.remote.watcher.stop()
    }

    if (err.code === remoteErrors.UNREACHABLE_COZY_CODE) {
      this.remote.watcher.stop()
      this.events.emit('offline')
    } else if (err instanceof syncErrors.SyncError) {
      switch (err.code) {
        case remoteErrors.NEEDS_REMOTE_MERGE_CODE:
          // Merging the newer remote revision usually lets a following retry
          // succeed or resolves the change (e.g. erased when deleted on both
          // sides): only alert the user when the conflict persists.
          if (
            change &&
            (change.doc.errors || 0) < NEEDS_REMOTE_MERGE_ALERT_ERRORS
          ) {
            break
          }
        // falls through
        case syncErrors.EXCLUDED_DIR_CODE:
        case syncErrors.INCOMPATIBLE_DOC_CODE:
        case syncErrors.MISSING_PERMISSIONS_CODE:
        case syncErrors.NO_DISK_SPACE_CODE:
        case remoteErrors.FILE_TOO_LARGE_CODE:
        case remoteErrors.INVALID_NAME_CODE:
        case remoteErrors.NO_COZY_SPACE_CODE:
        case remoteErrors.PATH_TOO_DEEP_CODE:
        case remoteErrors.REMOTE_MAINTENANCE_ERROR_CODE:
        case remoteErrors.UNKNOWN_REMOTE_ERROR_CODE:
        case remoteErrors.USER_ACTION_REQUIRED_CODE:
          this.events.emit(
            'user-alert',
            err,
            change && change.seq,
            change && change.operation.side != null && change.operation.side
          )
          break
        default:
        // Hide the error from the user as we should be able to solve it
      }
    } else {
      switch (err.code) {
        case remoteErrors.REMOTE_MAINTENANCE_ERROR_CODE:
        case remoteErrors.UNKNOWN_REMOTE_ERROR_CODE:
          this.events.emit('user-alert', err)
          break
        default:
        // Hide the error from the user as we should be able to solve it
      }
    }
  }

  async scheduleRetry(
    causes
    /*: Array<{| err: RemoteError |} | {| err: SyncError, change: Change |}> */
  ) {
    this.lifecycle.block()

    // Set the auto-retry interval.
    // Note: each call clears + resets retryInterval, so when multiple changes
    // block successively, the last retryDelay wins and earlier timers are
    // lost. This is accepted given the current boolean lifecycle.
    clearInterval(this.retryInterval)
    this.retryInterval = setInterval(
      () => this._onUserActionCommand({ cmd: 'retry' }),
      syncErrors.minRetryDelay(causes)
    )
  }

  async blockSyncFor(
    cause
    /*: {| err: RemoteError |} | {| err: SyncError, change: Change |} */
  ) {
    await this.registerBlockingCause(cause)
    await this.scheduleRetry([cause])
  }

  _blockedCauseKey({ docId, code } /*: { docId: ?string, code: string } */) {
    return docId != null ? docId : `remote:${code}`
  }

  resolveBlockingCause(key /*: string */) {
    const cause = this._blockedCauses.get(key)
    if (!cause) return

    this._blockedCauses.delete(key)

    this.events.emit(
      'user-action-done',
      cause.err,
      cause.change && cause.change.seq
    )
  }

  resolveSkippedChangeAlert(key /*: string */) {
    const skipped = this._skippedChangeAlerts.get(key)
    if (!skipped) return

    this._skippedChangeAlerts.delete(key)

    this.events.emit('user-action-done', skipped.err, skipped.seq)
  }

  // Blocking causes without change (watcher errors) are keyed `remote:<code>`
  // and stay registered until a watch run finally succeeds, so their user
  // alerts are not removed before the error is actually resolved.
  resolveRemoteCauses() {
    for (const key of this._blockedCauses.keys()) {
      if (key.startsWith('remote:')) this.resolveBlockingCause(key)
    }
  }

  async _onUserActionCommand(
    { cmd, alert } /*: { cmd: UserActionCommand, alert?: UserAlert } */
  ) {
    const release = await this.pouch.lock(this)
    try {
      if (alert) {
        const key = this._blockedCauseKey({
          docId: alert.doc && alert.doc.id,
          code: alert.code
        })

        // Read the cause before resolving, as resolveBlockingCause deletes it.
        const cause = this._blockedCauses.get(key)
        if (!cause) return

        this.resolveBlockingCause(key)

        switch (cmd) {
          case 'retry':
            await syncErrors.retry(cause, this)
            break
          case 'skip':
            await syncErrors.skip(cause, this)
            break
          case 'create-conflict':
            await syncErrors.createConflict(cause, this)
            break
          case 'link-directories':
            await syncErrors.linkDirectories(cause, this)
            break
          default:
            log.error('received invalid user action command', {
              path: cause.change && cause.change.doc.path,
              cmd,
              sentry: true
            })
            await syncErrors.retry(cause, this)
        }
        this.lifecycle.unblock()
      } else {
        const causes = Array.from(this._blockedCauses.values())
        const proceeded = await syncErrors.retryAll(causes, this)
        if (proceeded) this.lifecycle.unblock()
      }
    } finally {
      release()
    }
  }

  // Increment the counter of errors for this document
  //
  // Returns whether the error was recorded.
  async updateErrors(
    change /*: Change */,
    err /*: SyncError */
  ) /*: Promise<boolean> */ {
    const { doc } = change

    try {
      doc.errors = (doc.errors || 0) + 1

      // Make sure isUpToDate(sourceSideName, doc) is still true
      const sourceSideName = err.sideName ? otherSide(err.sideName) : 'local'
      metadata.markSide(sourceSideName, doc, doc)

      change.doc = await this.pouch.put(doc, { checkInvariants: false })
      return true
    } catch (err) {
      if (err.status === 409) {
        // A conflict means a watcher merged a new revision of this doc (or
        // erased it) and this error belongs to the superseded change, so don't
        // record it. A new revision will be processed by the sync loop
        // (success → cause resolved, failure → fresh cause) while an erased
        // record never shows up in its feed again (see `retryAll`).
        log.debug(`could not update doc errors for change ${change.seq}`, {
          err,
          path: doc.path
        })
      } else {
        // If we could not update the doc errors for another reason than a
        // revision conflict, there's not much we can do as skipping the change
        // requires to be able to udpate the doc.
        log.error(
          `could not update doc errors for change ${change.seq}; skipping`,
          { err, sentry: true }
        )
      }
      return false
    }
  }

  async skipChange(
    change /*: Change */,
    err /*: SyncError */
  ) /*: Promise<void> */ {
    const { doc } = change
    log.warn('skipping change', {
      err,
      path: doc.path,
      oldpath: _.get(doc, 'moveFrom.path')
    })

    this._blockedCauses.delete(change.id)

    doc.skipped = err.code
    await this.pouch.put(doc, { checkInvariants: false })
  }

  // The alert stays until a later change of the doc is applied (see
  // `resolveSkippedChangeAlert`).
  async skipChangeWithAlert(
    change /*: Change */,
    err /*: SyncError */
  ) /*: Promise<void> */ {
    await this.skipChange(change, err)
    this._skippedChangeAlerts.set(change.id, { err, seq: change.seq })
    this.events.emit(
      'user-alert',
      err,
      change.seq,
      change.operation.side != null && change.operation.side
    )
  }

  // Update rev numbers for both local and remote sides
  async updateRevs(
    doc /*: SavedMetadata */,
    side /*: SideName */
  ) /*: Promise<*> */ {
    metadata.markAsUpToDate(doc)
    try {
      await this.pouch.put(doc)
    } catch (err) {
      // Conflicts can happen here, for example if the cozy-stack has generated
      // a thumbnail before apply has finished. In that case, we try to
      // reconciliate the documents.
      if (err && err.status === 409) {
        const unsynced /*: SavedMetadata */ = await this.pouch.bySyncedPath(
          doc.path
        )
        const other = otherSide(side)
        await this.pouch.put({
          ...unsynced,
          sides: {
            target: unsynced.sides.target + 1, // increase target because of new merge
            [side]: doc.sides.target,
            [other]: unsynced.sides[other] + 1 // increase side to mark change as applied
          }
        })
      } else {
        log.error('Race condition on updateRevs', {
          path: doc.path,
          err,
          sentry: true
        })
      }
    }
  }

  // Trash a file or folder. If a folder was deleted on local, we try to trash
  // only this folder on the remote, not every files and folders inside it, to
  // preserve the tree in the trash.
  async trashWithParentOrByItself(
    doc /*: SavedMetadata */,
    side /*: Writer */
  ) /*: Promise<void> */ {
    const parentPath = dirname(doc.path)
    if (parentPath !== '.') {
      const parent /*: SavedMetadata */ = await this.pouch.bySyncedPath(
        parentPath
      )

      if (parent) {
        if (
          isMarkedForDeletion(parent) &&
          !metadata.isUpToDate(side.name, parent) // TODO: trash doc with parent even if parent was trashed on other side?
        ) {
          log.info(
            `${doc.docType} will be trashed within its parent directory`,
            {
              path: doc.path
            }
          )
          // XXX: doc will be erased from PouchDB as it is marked as `deleted`.
          // This means that, until the parent deletion is synchronized, our local
          // PouchDB won't reflect the reality.
          return
        } else if (await this.isMissing(parent, otherSide(side.name))) {
          // XXX: We haven't merged the parent deletion yet but it does not
          // exist anymore so we expect to receive and merge the event soon.
          log.info(
            `${doc.docType} will be trashed within its parent directory`,
            {
              path: doc.path
            }
          )
          // XXX: doc will be erased from PouchDB as it is marked as `deleted`.
          // This means that, until the parent deletion is synchronized, our local
          // PouchDB won't reflect the reality.
          return
        }
      }
    }

    if (metadata.isFolder(doc)) {
      log.info('folder will be trashed with its content', { path: doc.path })

      // Erase child records as they will be trashed with their parent
      const children = await this.pouch.byRecursivePath(doc.path)
      await this.pouch.eraseDocuments(children)

      for (const child of children) {
        // Erased children won't show up in the Sync feed again
        this.resolveSkippedChangeAlert(child._id)
        if (metadata.isFile(child)) {
          this.events.emit('delete-file', child)
        }

        // Remove potential child changes from the list of current changes to
        // apply.
        const maybeIndex = this.currentChangesToApply.findIndex(
          change => change.doc._id === child._id
        )
        if (maybeIndex) this.currentChangesToApply.splice(maybeIndex, 1)
      }
    } else {
      log.info('file will be trashed by itself', { path: doc.path })
    }

    // `delete-file` is emitted by `apply` when erasing the trashed record.
    await side.trashAsync(doc)
  }

  async isMissing(
    doc /*: SavedMetadata */,
    sideName /*: SideName */
  ) /*: Promise<boolean> */ {
    const docExists =
      sideName === 'remote'
        ? await this.remote.exists(doc.remote.path)
        : await this.local.exists(doc.local.path)
    return !docExists
  }
}

module.exports = {
  MAX_SYNC_RETRIES,
  compareChanges,
  Sync
}
