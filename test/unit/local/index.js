/* eslint-env mocha */
/* @flow */

const path = require('path')

const Promise = require('bluebird')
const fse = require('fs-extra')
const should = require('should')
const sinon = require('sinon')

const { TMP_DIR_NAME } = require('../../../core/config')
const { Local } = require('../../../core/local')
const desktopTrash = require('../../../core/local/desktop_trash')
const Builders = require('../../support/builders')
const { createTrashMock } = require('../../support/doubles/fs')
const configHelpers = require('../../support/helpers/config')
const { ContextDir } = require('../../support/helpers/context_dir')
const { LocalTestHelpers } = require('../../support/helpers/local')
const { WINDOWS_DEFAULT_MODE } = require('../../support/helpers/platform')
const pouchHelpers = require('../../support/helpers/pouch')

const CHAT_MIGNON_MOD_PATH = 'test/fixtures/chat-mignon-mod.jpg'

const streamer = (doc, content, err) => ({
  createReadStreamAsync(docToStream) {
    docToStream.should.equal(doc)
    const stream = new Builders()
      .stream()
      .push(content)
      .error(err)
      .build()
    return Promise.resolve(stream)
  }
})

describe('Local', function() {
  let builders, localHelpers, syncDir, trashMock

  before('instanciate config', configHelpers.createConfig)
  before('instanciate pouch', pouchHelpers.createDatabase)
  before('instanciate local', function() {
    trashMock = createTrashMock()

    this.prep = {}
    this.events = { emit: () => {} }
    this.local = new Local({ ...this, sendToTrash: trashMock.sendToTrash })

    localHelpers = new LocalTestHelpers(this)
    builders = new Builders(this)
    syncDir = new ContextDir(this.syncPath)
  })

  afterEach(() => localHelpers.clean())
  after('clean pouch', pouchHelpers.cleanDatabase)
  after('clean config directory', configHelpers.cleanConfig)

  describe('constructor', function() {
    it('has a base path', function() {
      this.local.syncPath.should.equal(this.syncPath)
    })

    it('has a tmp path', function() {
      let tmpPath = syncDir.abspath(TMP_DIR_NAME)
      this.local.tmpPath.should.equal(tmpPath)
    })

    it('has a side name', function() {
      should(this.local.name).eql('local')
    })
  })

  describe('desktop trash auto-purge', function() {
    const DAY = 24 * 60 * 60 * 1000
    let clock

    beforeEach(function() {
      clock = sinon.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      sinon.stub(desktopTrash, 'autoPurge').resolves()
      for (const method of ['start', 'resume', 'suspend', 'stop']) {
        sinon.stub(this.local.watcher, method).resolves()
      }
    })
    afterEach(() => {
      sinon.restore()
      clock.restore()
    })

    for (const [begin, end] of [
      ['start', 'stop'],
      ['resume', 'suspend']
    ]) {
      it(`runs on ${begin} then every day until ${end}`, async function() {
        await this.local[begin]()
        should(desktopTrash.autoPurge).have.been.calledOnce()
        should(desktopTrash.autoPurge).have.been.calledWith(this.config)

        clock.tick(DAY)
        should(desktopTrash.autoPurge).have.been.calledTwice()

        await this.local[end]()
        clock.tick(DAY)
        should(desktopTrash.autoPurge).have.been.calledTwice()
      })
    }
  })

  describe('createReadStream', function() {
    it('throws an error if no file for this document', async function() {
      let doc = { path: 'no-such-file' }
      await should(this.local.createReadStreamAsync(doc)).be.rejectedWith(
        /ENOENT/
      )
    })

    it('creates a readable stream for the document', async function() {
      const image = await fse.readFile(CHAT_MIGNON_MOD_PATH)

      const src = CHAT_MIGNON_MOD_PATH
      const dst = syncDir.abspath('read-stream.jpg')
      fse.copySync(src, dst)

      const doc = builders
        .metafile()
        .path('read-stream.jpg')
        .data(image)
        .build()
      const stream = await this.local.createReadStreamAsync(doc)
      should.exist(stream)
      await should(builders.checksum(stream).create()).be.fulfilledWith(
        doc.md5sum
      )
    })
  })

  describe('updateMetadataAsync', () => {
    it('chmod -x for a non-executable file', async function() {
      const doc = {
        docType: 'file',
        path: 'non-exec-file'
      }
      await syncDir.ensureFileMode(doc.path, 0o777)

      await this.local.updateMetadataAsync(doc)

      should(await syncDir.octalMode(doc)).equal(
        process.platform === 'win32' ? WINDOWS_DEFAULT_MODE : '644'
      )
    })

    it('chmod +x for an executable file', async function() {
      let date = new Date('2015-11-09T05:06:07Z')
      let filePath = syncDir.abspath('exec-file')
      fse.ensureFileSync(filePath)

      await this.local.updateMetadataAsync({
        docType: 'file',
        path: 'exec-file',
        updated_at: date,
        executable: true
      })

      const mode = (await fse.stat(filePath)).mode
      if (process.platform === 'win32') {
        should(+mode & 0o100).equal(0)
      } else {
        should(+mode & 0o100).not.equal(0)
      }
    })

    it('updates mtime for a file', async function() {
      let date = new Date('2015-10-09T05:06:07Z')
      let filePath = syncDir.abspath('utimes-file')
      fse.ensureFileSync(filePath)

      await this.local.updateMetadataAsync({
        path: 'utimes-file',
        updated_at: date
      })

      const mtime = (await fse.stat(filePath)).mtime
      should(+mtime).equal(+date)
    })

    it('updates mtime for a directory', async function() {
      let date = new Date('2015-10-09T05:06:07Z')
      let folderPath = syncDir.abspath('utimes-folder')
      fse.ensureDirSync(folderPath)

      await this.local.updateMetadataAsync({
        path: 'utimes-folder',
        updated_at: date
      })

      const mtime = (await fse.statSync(folderPath)).mtime
      should(+mtime).equal(+date)
    })
  })

  describe('inodeSetter', () => {
    let fullPath

    beforeEach(() => {
      fullPath = doc => syncDir.abspath(doc.path)
    })

    it('sets ino for a file', function(done) {
      const doc /*: { path: string, ino?: number } */ = {
        path: 'file-needs-ino'
      }
      fse.ensureFileSync(fullPath(doc))
      const inodeSetter = this.local.inodeSetter(doc)
      inodeSetter(err => {
        should.not.exist(err)
        should(doc.ino).be.a.Number()
        done()
      })
    })

    it('sets ino for a directory', function(done) {
      const doc /*: { path: string, ino?: number } */ = {
        path: 'dir-needs-ino'
      }
      fse.ensureDirSync(fullPath(doc))
      const inodeSetter = this.local.inodeSetter(doc)
      inodeSetter(err => {
        should.not.exist(err)
        should(doc.ino).be.a.Number()
        done()
      })
    })
  })

  describe('fileExistsLocally', () => {
    it('checks file existence as a binary in the db and on disk', async function() {
      const filePath = path.resolve(this.syncPath, 'folder', 'testfile')
      await should(this.local.fileExistsLocally('deadcafe')).be.fulfilledWith(
        false
      )
      fse.ensureFileSync(filePath)
      const doc = {
        _id: 'folder/testfile',
        path: 'folder/testfile',
        docType: 'file',
        md5sum: 'deadcafe',
        sides: {
          target: 1,
          local: 1
        }
      }
      this.pouch.db.put(doc)
      await should(this.local.fileExistsLocally('deadcafe')).be.fulfilledWith(
        filePath
      )
    })
  })

  describe('exists', () => {
    it('checks for file existence on disk', async function() {
      const filepath = 'folder/testfile'

      await should(this.local.exists(filepath)).be.fulfilledWith(false)

      fse.ensureFileSync(this.local.abspath(filepath))

      await should(this.local.exists(filepath)).be.fulfilledWith(true)
    })

    it('checks for dir existence on disk', async function() {
      const dirpath = 'folder/testdir'

      await should(this.local.exists(dirpath)).be.fulfilledWith(false)

      fse.ensureDirSync(this.local.abspath(dirpath))

      await should(this.local.exists(dirpath)).be.fulfilledWith(true)
    })
  })

  describe('addFile', function() {
    beforeEach(function() {
      sinon.spy(this.events, 'emit')
    })
    afterEach(function() {
      this.events.emit.restore()
    })

    it('creates the file by downloading it', async function() {
      const content = 'foobar'
      const doc = builders
        .metafile()
        .path('files/file-from-remote')
        .updatedAt(new Date('2015-10-09T04:05:06Z'))
        .data(content)
        .build()
      this.local.other = streamer(doc, content)

      try {
        await this.local.addFileAsync(doc)

        const filePath = syncDir.abspath(doc.path)
        const stats = await fse.stat(filePath)
        should(stats.isFile()).be.true()
        should(+stats.mtime).equal(new Date(doc.updated_at).getTime())
        await should(
          fse.readFile(filePath, { encoding: 'utf-8' })
        ).be.fulfilledWith(content)
        should(doc.ino).be.a.Number()
      } finally {
        this.local.other = null
      }
    })

    it('creates the file from another file with same checksum', async function() {
      sinon.spy(this.local, 'fileExistsLocally')

      const content = 'foo bar baz'

      const other = await builders
        .metafile()
        .path('files/my-checkum-is-456')
        .data(content)
        .upToDate()
        .create()
      await syncDir.outputFile(other.path, content)

      const doc = builders
        .metafile()
        .path('files/file-with-same-checksum')
        .updatedAt('2015-10-09T04:05:07Z')
        .data(content)
        .build()

      try {
        await this.local.addFileAsync(doc)

        should(this.local.fileExistsLocally).have.been.calledWith(doc.md5sum)

        const filePath = syncDir.abspath(doc.path)
        const stats = await fse.stat(filePath)
        should(stats.isFile()).be.true()
        should(+stats.mtime).equal(new Date(doc.updated_at).getTime())
        await should(
          fse.readFile(filePath, { encoding: 'utf-8' })
        ).be.fulfilledWith('foo bar baz')
      } finally {
        this.local.fileExistsLocally.restore()
      }
    })

    it('can create a file in the root', async function() {
      const content = 'foobaz'
      const doc = builders
        .metafile()
        .path('file-in-root')
        .updatedAt(new Date('2015-10-09T04:05:19Z'))
        .data(content)
        .build()
      this.local.other = streamer(doc, content)

      try {
        await this.local.addFileAsync(doc)

        const filePath = syncDir.abspath(doc.path)
        const stats = await fse.stat(filePath)
        should(stats.isFile()).be.true()
        should(+stats.mtime).equal(new Date(doc.updated_at).getTime())
        await should(
          fse.readFile(filePath, { encoding: 'utf-8' })
        ).be.fulfilledWith(content)
      } finally {
        this.local.other = null
      }
    })

    it('aborts when the download is incorrect', async function() {
      const content = 'foo'
      const invalidContent = 'bar'
      const doc = builders
        .metafile()
        .path('files/file-from-remote-2')
        .updatedAt(new Date('2015-10-09T04:05:16Z'))
        .data(content)
        .build()
      this.local.other = streamer(doc, invalidContent)

      try {
        await should(this.local.addFileAsync(doc)).be.rejectedWith(
          'Invalid checksum'
        )
        const filePath = syncDir.abspath(doc.path)
        await should(fse.exists(filePath)).be.fulfilledWith(false)
      } finally {
        this.local.other = null
      }
    })

    it('adds write permission to existing read-only Cozy Note', async function() {
      const doc = {
        docType: 'file',
        mime: 'text/vnd.cozy.note+markdown',
        path: 'my-note.cozy-note',
        updated_at: new Date('2015-10-09T04:05:19Z'),
        md5sum: 'gDOOedLKm5wJDrqqLvKTxw=='
      }

      await syncDir.outputFile(doc.path, 'initial content')
      await syncDir.ensureFileMode(doc.path, 0o444)

      this.local.other = streamer(doc, 'foobaz')
      await this.local.addFileAsync(doc)
      this.local.other = null

      const filePath = syncDir.abspath(doc.path)
      should(fse.statSync(filePath).isFile()).be.true()
      should(fse.readFileSync(filePath, { encoding: 'utf-8' })).equal('foobaz')
      should(fse.statSync(filePath)).have.property('mtime', doc.updated_at)

      should(await syncDir.octalMode(doc)).equal(
        process.platform === 'win32' ? WINDOWS_DEFAULT_MODE : '644'
      )
    })

    describe('when md5sum matches but size does not', () => {
      const message = 'Invalid size'
      const corruptData = 'hell'
      const validData = corruptData + 'o'
      let doc

      beforeEach('set up doc', () => {
        doc = builders
          .metafile()
          .data(corruptData)
          .build()
        doc.size = validData.length
      })

      beforeEach('stub #createReadStreamAsync() on the other side', function() {
        this.local.other = streamer(doc, corruptData)
      })

      afterEach(
        'restore #createReadStreamAsync() on the other side',
        function() {
          this.local.other = null
        }
      )

      it('rejects', async function() {
        await should(this.local.addFileAsync(doc)).be.rejectedWith(message)
      })

      const addFileRejection = async function() {
        await this.local.addFileAsync(doc).catch(() => {})
      }

      describe('existing local file with valid data', () => {
        beforeEach(() => syncDir.outputFile(doc, validData))
        afterEach(() => syncDir.unlink(doc))
        beforeEach(addFileRejection)

        it('is not overridden to prevent valid data loss', async function() {
          await should(syncDir.readFile(doc)).be.fulfilledWith(validData)
        })
      })

      describe('missing local file', () => {
        beforeEach(addFileRejection)

        it('is not downloaded to prevent confusion', async function() {
          await should(syncDir.exists(doc)).be.fulfilledWith(false)
        })
      })
    })

    describe('when we encounter a network error during the download', () => {
      const message = 'ERR_CONNECTION_RESET'
      const data = 'hello'
      let doc

      beforeEach('set up doc', () => {
        doc = builders
          .metafile()
          .data(data)
          .build()
      })

      beforeEach('stub #createReadStreamAsync() on the other side', function() {
        this.local.other = streamer(doc, data, new Error(message))
      })

      afterEach(
        'restore #createReadStreamAsync() on the other side',
        function() {
          this.local.other = null
        }
      )

      it('rejects', async function() {
        await should(this.local.addFileAsync(doc)).be.rejectedWith(message)
      })
    })
  })

  describe('addFolder', function() {
    it('creates the folder', async function() {
      const doc = builders
        .metadir()
        .path('parent/folder-to-create')
        .updatedAt(new Date('2015-10-09T05:06:08Z'))
        .build()
      const folderPath = syncDir.abspath(doc.path)

      await this.local.addFolderAsync(doc)

      const stats = await fse.stat(folderPath)
      should(stats.isDirectory()).be.true()
      should(+stats.mtime).equal(new Date(doc.updated_at).getTime())
      should(doc.ino).be.a.Number()
    })

    it('updates mtime if the folder already exists', async function() {
      const doc = builders
        .metadir()
        .path('parent/folder-to-create')
        .updatedAt(new Date('2015-10-09T05:06:08Z'))
        .build()
      const folderPath = syncDir.abspath(doc.path)
      fse.ensureDirSync(folderPath)

      await this.local.addFolderAsync(doc)

      const stats = await fse.stat(folderPath)
      should(stats.isDirectory()).be.true()
      should(+stats.mtime).equal(new Date(doc.updated_at).getTime())
    })
  })

  describe('overwriteFile', () => {
    it('writes the new content of a file', async function() {
      const newContent = 'Hello world'
      const doc = builders
        .metafile()
        .path('a-file-to-overwrite')
        .data(newContent)
        .updatedAt(new Date('2015-10-09T05:06:07Z'))
        .build()
      this.local.other = streamer(doc, newContent)

      const filePath = syncDir.abspath(doc.path)
      fse.writeFileSync(filePath, 'old content')

      try {
        await this.local.overwriteFileAsync(doc)

        const stats = await fse.stat(filePath)
        should(stats.isFile()).be.true()
        should(+stats.mtime).equal(new Date(doc.updated_at).getTime())
        await should(
          fse.readFile(filePath, { encoding: 'utf-8' })
        ).be.fulfilledWith(newContent)
      } finally {
        this.local.other = null
      }
    })
  })

  describe('updateFileMetadata', () => {
    it('updates metadata', async function() {
      const doc = builders
        .metafile()
        .path('file-to-update')
        .updatedAt('2015-11-10T05:06:07Z')
        .build()
      const filePath = syncDir.abspath(doc.path)
      await fse.ensureFile(filePath)
      await this.local.updateFileMetadataAsync(doc)
      await should(fse.exists(filePath)).be.fulfilledWith(true)
      should(+(await fse.stat(filePath)).mtime).equal(+new Date(doc.updated_at))
    })
  })

  describe('updateFolder', () => {
    it('calls addFolder', async function() {
      const doc = builders
        .metadir()
        .path('a-folder-to-update')
        .build()
      sinon.stub(this.local, 'addFolderAsync').resolves()
      await this.local.updateFolderAsync(doc)
      should(this.local.addFolderAsync).be.calledWith(doc)
      this.local.addFolderAsync.restore()
    })
  })

  describe('move', function() {
    context('with file', function() {
      let dstFile, srcFile

      beforeEach(async () => {
        srcFile = builders
          .metafile()
          .path('src/file')
          .build()
        dstFile = builders
          .metafile()
          .path('dst/file')
          .olderThan(srcFile)
          .build()

        await fse.emptyDir(syncDir.root)
      })

      it('moves the file and updates its mtime', async function() {
        await syncDir.outputFile(srcFile, 'foobar')
        await syncDir.ensureParentDir(dstFile)

        await this.local.moveAsync(dstFile, srcFile)

        should(await syncDir.tree()).deepEqual(['dst/', 'dst/file', 'src/'])
        should((await syncDir.mtime(dstFile)).getTime()).equal(
          new Date(dstFile.updated_at).getTime()
        )
        should(await syncDir.readFile(dstFile)).equal('foobar')
      })

      it('throws ENOENT on missing source', async function() {
        await syncDir.emptyDir(path.dirname(srcFile.path))
        await syncDir.emptyDir(path.dirname(dstFile.path))

        await should(this.local.moveAsync(dstFile, srcFile)).be.rejectedWith({
          code: 'ENOENT'
        })

        should(await syncDir.tree()).deepEqual(['dst/', 'src/'])
      })

      it('throws ENOENT on missing destination parent', async function() {
        await syncDir.outputFile(srcFile, 'foobar')
        await syncDir.removeParentDir(dstFile)

        await should(this.local.moveAsync(dstFile, srcFile)).be.rejectedWith({
          code: 'ENOENT'
        })

        should(await syncDir.tree()).deepEqual(['src/', 'src/file'])
      })

      it('throws a custom Error on existing destination', async function() {
        await syncDir.outputFile(srcFile, 'src/file content')
        await syncDir.outputFile(dstFile, 'dst/file content')

        await should(this.local.moveAsync(dstFile, srcFile)).be.rejectedWith(
          /already exists/
        )

        should(await syncDir.tree()).deepEqual([
          'dst/',
          'dst/file',
          'src/',
          'src/file'
        ])
      })

      it('throws a custom Error on existing destination (and missing source)', async function() {
        await syncDir.ensureParentDir(srcFile)
        await syncDir.outputFile(dstFile, 'dst/file content')

        await should(this.local.moveAsync(dstFile, srcFile)).be.rejectedWith(
          /already exists/
        )

        should(await syncDir.tree()).deepEqual(['dst/', 'dst/file', 'src/'])
      })
    })

    context('with folder', function() {
      let dstDir, srcDir

      beforeEach(async () => {
        srcDir = builders
          .metadir()
          .path('src/dir')
          .build()
        dstDir = builders
          .metadir()
          .path('dst/dir')
          .olderThan(srcDir)
          .build()

        await fse.emptyDir(syncDir.root)
      })

      it('moves the folder and updates its mtime', async function() {
        await syncDir.ensureDir(srcDir)
        await syncDir.ensureParentDir(dstDir)

        await this.local.moveAsync(dstDir, srcDir)

        should(await syncDir.tree()).deepEqual(['dst/', 'dst/dir/', 'src/'])
        should((await syncDir.mtime(dstDir)).getTime()).equal(
          new Date(dstDir.updated_at).getTime()
        )
      })

      it('throws ENOENT on missing source', async function() {
        await syncDir.ensureParentDir(srcDir)
        await syncDir.ensureParentDir(dstDir)

        await should(this.local.moveAsync(dstDir, srcDir)).be.rejectedWith({
          code: 'ENOENT'
        })

        should(await syncDir.tree()).deepEqual(['dst/', 'src/'])
      })

      it('throws ENOENT on missing destination parent', async function() {
        await syncDir.ensureDir(srcDir)

        await should(this.local.moveAsync(dstDir, srcDir)).be.rejectedWith({
          code: 'ENOENT'
        })

        should(await syncDir.tree()).deepEqual(['src/', 'src/dir/'])
      })

      it('throws a custom Error on existing destination', async function() {
        await syncDir.ensureDir(srcDir)
        await syncDir.ensureDir(dstDir)

        await should(this.local.moveAsync(dstDir, srcDir)).be.rejectedWith(
          /already exists/
        )

        should(await syncDir.tree()).deepEqual([
          'dst/',
          'dst/dir/',
          'src/',
          'src/dir/'
        ])
      })

      it('throws a custom Error on existing destination (and missing source)', async function() {
        await syncDir.ensureParentDir(srcDir)
        await syncDir.ensureDir(dstDir)

        await should(this.local.moveAsync(dstDir, srcDir)).be.rejectedWith(
          /already exists/
        )

        should(await syncDir.tree()).deepEqual(['dst/', 'dst/dir/', 'src/'])
      })
    })
  })

  describe('trash', () => {
    it('deletes a file from the local filesystem', async function() {
      const doc = await builders
        .metafile()
        .path('FILE-TO-DELETE')
        .upToDate()
        .create()
      const filePath = syncDir.abspath(doc.path)
      fse.ensureFileSync(filePath)

      await this.pouch.db.remove(doc)
      await this.local.trashAsync(doc)
      await should(fse.exists(filePath)).be.fulfilledWith(false)
    })

    it('deletes a folder from the local filesystem', async function() {
      const doc = await builders
        .metadir()
        .path('FOLDER-TO-DELETE')
        .upToDate()
        .create()
      const folderPath = syncDir.abspath(doc.path)
      fse.ensureDirSync(folderPath)

      await this.pouch.db.remove(doc)
      await this.local.trashAsync(doc)
      await should(fse.exists(folderPath)).be.fulfilledWith(false)
    })

    context('when the document is missing on the filesystem', () => {
      it('does not throw', async function() {
        const doc = await builders
          .metafile()
          .path('FILE-TO-DELETE')
          .upToDate()
          .create()
        const filePath = syncDir.abspath(doc.path)
        fse.remove(filePath)

        await this.pouch.db.remove(doc)
        await should(this.local.trashAsync(doc)).be.fulfilled()
        await should(fse.exists(filePath)).be.fulfilledWith(false)
      })
    })

    context('when the trash succeeds without removing the document', () => {
      beforeEach(() => trashMock.sendToTrash.resolves())
      afterEach(() => trashMock.reset())

      it('does not delete it', async function() {
        const doc = builders
          .metafile()
          .path('FILE-TO-DELETE')
          .build()
        const filePath = syncDir.abspath(doc.path)
        await fse.outputFile(filePath, 'content')

        await this.local.trashAsync(doc)

        should(await fse.readFile(filePath, 'utf8')).equal('content')
      })
    })

    context('when the document cannot be sent to the trash', () => {
      const desktopTrash = '.system-trash-twake-desktop'
      const trashedPaths = async name => {
        const trashPath = syncDir.abspath(desktopTrash)
        const dirs = await fse.readdir(trashPath)
        return dirs.map(dir => path.join(trashPath, dir, name))
      }

      beforeEach(() => trashMock.withFailingTrash())
      afterEach(() => trashMock.reset())

      it('moves a file to a dated folder of the desktop trash', async function() {
        const doc = builders
          .metafile()
          .path(path.normalize('dir/FILE-TO-DELETE'))
          .build()
        const filePath = syncDir.abspath(doc.path)
        await fse.outputFile(filePath, 'content')

        await this.local.trashAsync(doc)

        await should(fse.exists(filePath)).be.fulfilledWith(false)
        const trashed = await trashedPaths('FILE-TO-DELETE')
        should(trashed).have.length(1)
        should(await fse.readFile(trashed[0], 'utf8')).equal('content')
        should(path.basename(path.dirname(trashed[0]))).match(
          /^\d{4}-\d{2}-\d{2}T\d{2}_\d{2}_\d{2}\.\d{3}Z-\w{6}$/
        )
      })

      it('moves a folder with its content', async function() {
        const doc = builders
          .metadir()
          .path('FOLDER-TO-DELETE')
          .build()
        const folderPath = syncDir.abspath(doc.path)
        await fse.outputFile(path.join(folderPath, 'sub/file'), 'content')

        await this.local.trashAsync(doc)

        await should(fse.exists(folderPath)).be.fulfilledWith(false)
        const [trashed] = await trashedPaths('FOLDER-TO-DELETE')
        should(
          await fse.readFile(path.join(trashed, 'sub/file'), 'utf8')
        ).equal('content')
      })

      it('keeps every document trashed from the same path', async function() {
        const doc = builders
          .metafile()
          .path('FILE-TO-DELETE')
          .build()
        const filePath = syncDir.abspath(doc.path)

        await fse.outputFile(filePath, 'first')
        await this.local.trashAsync(doc)
        await fse.outputFile(filePath, 'second')
        await this.local.trashAsync(doc)

        const contents = await Promise.all(
          (await trashedPaths('FILE-TO-DELETE')).map(trashed =>
            fse.readFile(trashed, 'utf8')
          )
        )
        should(contents.sort()).deepEqual(['first', 'second'])
      })

      context('nor moved to the desktop trash', () => {
        beforeEach(() => {
          const err /*: Object */ = new Error('cross-device')
          err.code = 'EXDEV'
          sinon.stub(fse, 'rename').rejects(err)
        })
        afterEach(() => fse.rename.restore())

        it('rejects and leaves the document in place', async function() {
          const doc = builders
            .metafile()
            .path('FILE-TO-DELETE')
            .build()
          const filePath = syncDir.abspath(doc.path)
          await fse.outputFile(filePath, 'content')

          await should(this.local.trashAsync(doc)).be.rejectedWith({
            code: 'EXDEV'
          })

          should(await fse.readFile(filePath, 'utf8')).equal('content')
          should(await fse.readdir(syncDir.abspath(desktopTrash))).be.empty()
        })
      })
    })
  })
})
