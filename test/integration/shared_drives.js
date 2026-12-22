/* @flow */
/* eslint-env mocha */

const should = require('should')

const { FILES_DOCTYPE } = require('../../core/remote/constants')
const { runActions } = require('../../dev/capture/remote')
const TestHelpers = require('../support/helpers')
const configHelpers = require('../support/helpers/config')
const pouchHelpers = require('../support/helpers/pouch')
const { init } = require('../support/helpers/scenarios')

describe('Shared drives helpers', function() {
  // Sharing a drive takes several seconds with the stack of the macOS CI
  if (process.env.CI && process.platform === 'darwin') {
    this.timeout(2 * 60 * 1000)
  }

  let helpers

  before(configHelpers.createConfig)
  before(configHelpers.registerClient)
  beforeEach(pouchHelpers.createDatabase)
  beforeEach(function() {
    helpers = TestHelpers.init(this)
  })

  afterEach(() => helpers.clean())
  afterEach(pouchHelpers.cleanDatabase)
  after(configHelpers.cleanConfig)

  const fetchJSON = (side, method, path, body) =>
    side.client.getStackClient().fetchJSON(method, path, body)

  const listDrives = async side => {
    const { data } = await fetchJSON(side, 'GET', '/sharings/drives')
    return data
  }

  const findChange = async (side, drive, id) => {
    const { results } = await fetchJSON(
      side,
      'GET',
      `/sharings/drives/${drive.id}/_changes?include_docs=true`
    )
    return results.find(change => change.id === id)
  }

  const createDirectoryInDrive = (side, drive, name) =>
    fetchJSON(
      side,
      'POST',
      `/sharings/drives/${drive.id}/${drive.root}?Type=directory&Name=${name}`
    )

  describe('create', () => {
    it('shares a drive of the peer with the user', async () => {
      const drive = await helpers.drives.create({
        name: 'Team',
        owner: 'peer',
        recipients: { user: 'read-write' }
      })

      should(drive).have.properties({
        name: 'Team',
        owner: 'peer',
        recipients: { user: 'read-write' }
      })
      const [received, ...others] = await listDrives(helpers.remote)
      should(others).be.empty()
      should(received.id).equal(drive.id)
      should(received.attributes.rules[0]).have.properties({
        title: 'Team',
        doctype: FILES_DOCTYPE,
        values: [drive.root]
      })
      should(received.attributes.members[1].read_only).not.be.true()
      await should(
        createDirectoryInDrive(helpers.remote, drive, 'dir')
      ).be.fulfilled()
      should(await helpers.drives.peer.treeWithoutTrash()).deepEqual([
        'Team/',
        'Team/dir/'
      ])
    })

    it('shares a drive the user can only read', async () => {
      const drive = await helpers.drives.create({
        name: 'Team',
        owner: 'peer',
        recipients: { user: 'read-only' }
      })

      const [received] = await listDrives(helpers.remote)
      should(received.id).equal(drive.id)
      should(received.attributes.members[1].read_only).be.true()
      await should(
        createDirectoryInDrive(helpers.remote, drive, 'dir')
      ).be.rejectedWith({ status: 403 })
    })

    it('shares a drive of the user with the peer', async () => {
      const drive = await helpers.drives.create({
        name: 'Team',
        owner: 'user',
        recipients: { peer: 'read-write' }
      })

      should(await helpers.remote.treeWithoutTrash()).deepEqual(['Team/'])
      const [received] = await listDrives(helpers.drives.peer)
      should(received.id).equal(drive.id)
    })

    it('only shares a drive with the instance which does not own it', async () => {
      await should(
        helpers.drives.create({
          name: 'Team',
          owner: 'peer',
          recipients: { peer: 'read-write' }
        })
      ).be.rejectedWith(/can only be shared with the user/)
      should(await listDrives(helpers.drives.peer)).be.empty()
    })
  })

  describe('share', () => {
    it('leaves the drive to be accepted by its recipient', async () => {
      const drive = await helpers.drives.share({
        name: 'Team',
        owner: 'peer',
        recipients: { user: 'read-write' }
      })
      should(await listDrives(helpers.remote)).be.empty()

      await helpers.drives.accept(drive)
      should(await listDrives(helpers.remote)).have.length(1)
    })
  })

  describe('ownerOf', () => {
    it('changes the documents seen by the recipient', async () => {
      const drive = await helpers.drives.create({
        name: 'Team',
        owner: 'peer',
        recipients: { user: 'read-write' }
      })
      const owner = helpers.drives.ownerOf(drive)
      const change = id => findChange(helpers.remote, drive, id)

      const dir = await owner.createDirectoryByPath('/Team/dir')
      const file = await owner.createFile('file', 'initial', {
        dirId: drive.root
      })
      should((await change(file._id)).doc).have.properties({
        name: 'file',
        dir_id: drive.root,
        md5sum: file.md5sum
      })

      const updated = await owner.updateFileById(file._id, 'updated', {
        name: 'file'
      })
      should((await change(file._id)).doc.md5sum).equal(updated.md5sum)

      await owner.move(updated, 'Team/dir/moved')
      should((await change(file._id)).doc).have.properties({
        name: 'moved',
        dir_id: dir._id
      })

      await owner.trashById(file._id)
      should(await change(file._id)).have.property('deleted', true)
    })
  })

  describe('locate', () => {
    it('finds the instance and path of a document from its local path', async () => {
      const { drives, remote } = helpers
      should(drives.locate('Sharings/a')).deepEqual({
        side: remote,
        path: '/Sharings/a',
        received: false
      })

      await drives.create({
        name: 'Received',
        owner: 'peer',
        recipients: { user: 'read-write' }
      })
      await drives.create({
        name: 'Owned',
        owner: 'user',
        recipients: { peer: 'read-write' }
      })

      should(drives.locate('Sharings/Received/dir/')).deepEqual({
        side: drives.peer,
        path: '/Received/dir',
        received: true
      })
      should(drives.locate('Owned/dir/file')).deepEqual({
        side: remote,
        path: '/Owned/dir/file',
        received: false
      })
      should(drives.locate('file')).deepEqual({
        side: remote,
        path: '/file',
        received: false
      })
      should(() => drives.locate('Sharings/Owned/file')).throw(
        /no received drive/i
      )
    })
  })

  describe('scenarios', () => {
    it('share their drives before creating their documents', async () => {
      await helpers.local.setupTrash()
      await init(
        {
          drives: [
            {
              name: 'Received',
              owner: 'peer',
              recipients: { user: 'read-only' }
            },
            {
              name: 'Owned',
              owner: 'user',
              recipients: { peer: 'read-write' }
            }
          ],
          init: [
            { ino: 1, path: 'Owned/' },
            { ino: 2, path: 'Owned/file' },
            { ino: 3, path: 'Sharings/Received/file' }
          ]
        },
        helpers
      )

      // Each instance owns a drive and receives the other one
      should(await listDrives(helpers.remote)).have.length(2)
      should(await listDrives(helpers.drives.peer)).have.length(2)
      should(await helpers.drives.receivedTree()).deepEqual([
        'Sharings/',
        'Sharings/Received/',
        'Sharings/Received/file'
      ])
      // Received drives are not synchronized yet
      should(await helpers.local.tree()).deepEqual(['Owned/', 'Owned/file'])
      should(await helpers.metadataTree()).deepEqual(['Owned/', 'Owned/file'])
    })

    it('cannot move a document out of a received drive', async () => {
      const drive = await helpers.drives.create({
        name: 'Team',
        owner: 'peer',
        recipients: { user: 'read-write' }
      })
      await helpers.drives.peer.createFile('file', 'content', {
        dirId: drive.root
      })

      await should(
        runActions(
          { actions: [{ type: 'mv', src: 'Sharings/Team/file', dst: 'file' }] },
          helpers
        )
      ).be.rejectedWith(/between two instances/)
    })
  })

  describe('clean', () => {
    it('revokes the drives of both owners', async () => {
      await helpers.drives.create({
        name: 'Received',
        owner: 'peer',
        recipients: { user: 'read-write' }
      })
      await helpers.drives.create({
        name: 'Owned',
        owner: 'user',
        recipients: { peer: 'read-write' }
      })

      await helpers.clean()

      should(await listDrives(helpers.remote)).be.empty()
      should(await listDrives(helpers.drives.peer)).be.empty()
      should(await helpers.remote.treeWithoutTrash()).be.empty()
      should(await helpers.drives.peer.treeWithoutTrash()).be.empty()
    })
  })
})
