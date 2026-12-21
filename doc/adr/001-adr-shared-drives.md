# ADR: Shared drives support

## Status

Accepted

## Date

2026-12-21

## Context

cozy-stack has shared drives: sharings of `io.cozy.files` whose
`io.cozy.sharings` document has `drive: true`. They differ from classic
Cozy-to-Cozy sharings on the point that matters most to a sync client: **the
files are not replicated on the recipient's instance**. A member reaches them
through their own stack, which proxies every request to the owner's instance.

Today the desktop client only synchronizes the user's own tree, through
`/files/*` and the `/files/_changes` feed. A received shared drive therefore
shows up in the synchronized folder as a `<title>.url` shortcut file, and its
content is not available on the computer.

### What the stack provides

The facts below come from cozy-stack `docs/shared-drives.md`,
`web/sharings/drives.go`, `web/files/files.go` and
`model/sharing/invitation.go`.

- **Discovery.** `GET /sharings/drives` lists the active shared drives of the
  instance, owned and received, up to 1000. Each one gives the sharing id,
  the owner, the members, `drive_root_type` (`directory` or `file`), the id
  of the root on the owner's instance (`rules[0].values[0]`) and the name of
  the drive (`rules[0].title`). A drive the member has not accepted yet is
  not active, so it is not listed: it becomes active once accepted, by the
  member or automatically.
- **Sharing documents.** The `io.cozy.sharings` document of a drive on the
  member's instance is updated when the drive is accepted, when it ends
  (`active` becomes false), when the rights of the member change and when
  the drive is renamed. Each update emits a realtime event.
- **Shortcut.** Today, for each received drive, the stack creates a shortcut
  file `<title>.url` at the root of the recipient's personal space, which
  appears in the personal `/files/_changes` feed like any other file. This
  design assumes it does not anymore: a shared drive has no shortcut,
  pending or accepted, and the existing ones are removed (see the
  prerequisites).
- **Name.** The name of a drive is the name of its root when it is created.
  When the owner, or a member who can write, renames the root, the stack
  updates the name in the sharing document of every member, with a single
  attempt whose failure is only logged. Moving the root does not change it,
  and `PATCH /sharings/:id` changes it without renaming the root. Nothing
  makes the names unique: a member can receive two drives with the same
  name. A member who renames the root goes through the routes of the drive:
  their instance relays the request, the owner's instance renames the root,
  and the new name reaches the member's instance like any other member's.
  The stack refuses to rename the root of a drive provisioned for an
  organization.
- **Proxied API.** Everything under `/sharings/drives/:id/` mirrors the
  `/files` API: metadata, download, upload, creation, rename and move inside
  the drive (`PATCH`), trash, restore, destroy, versions, thumbnails.
  Identifiers are those of the owner's instance, and documents carry a
  `driveId` attribute holding the sharing id.
- **Authorization.** The recipient's stack checks that the token has the verb
  on the whole `io.cozy.files` doctype, then swaps it for the drive
  credentials. The OAuth token of the desktop client is therefore enough: no
  extra token per drive.
- **Changes feed.** `GET /sharings/drives/:id/_changes` is the owner's
  `io.cozy.files` feed filtered on the drive. Its sequences are those of the
  owner's database, so they cannot be compared with the sequences of the
  personal feed or of another drive. The stack decides from the current path
  of each changed document and keeps no history of what was in a drive, which
  has three effects:
  - every changed document of the owner that is not in the drive comes back
    as a deletion, whether it left the drive or never was in it. A deletion
    only carries an identifier and a revision, not `driveId`;
  - with two drives of the same owner, the feed of one emits deletions for
    the documents of the other;
  - when a directory is moved into the drive, its sub-directories are emitted
    but not the files they contain, since those are not modified.

  The paths of this feed start with the name of the drive root on the
  owner's instance (`/Team/Meetings/Checklist.txt`), and the root itself is
  emitted as a document of the drive, with the path `/Team`. When the root is
  renamed or moved, the stack rewrites the path of every directory under it:
  each of them comes back in the feed, the files do not.

  The exclusions of the member's client (`not_synchronized_on`) are not
  applied to this feed today: the request reaches the owner's instance with
  the credentials of the drive. Between two stacks, the member's stack relays
  the answer without modifying it. For the same reason, the files the antivirus
  policy forbids to download are not removed from this feed, as they are from
  the personal feed for a desktop client: their download answers `451`.
- **Nested drives.** The root of a drive can lie inside another drive of the
  same owner. The feed of the outer drive then emits the content of the inner
  one, and the feed of the inner drive emits the same documents, with the
  same identifiers, another path and its own `driveId`: that attribute is
  the drive of the route, not the closest root. A member of both drives gets
  each of these documents in two feeds, and their access to it is the widest
  of what the two drives grant.
- **File-root drives.** When the root is a single file, the feed only returns
  that file. It can be read, downloaded, overwritten and renamed; nothing can
  be created, and it cannot be moved.
- **Listing.** There is no `_find` route for a drive. The content of a
  directory is listed with `GET /sharings/drives/:id/:dir-id`, with
  pagination.
- **Realtime.** `GET /sharings/drives/:id/realtime` is a websocket filtered on
  the drive. Connecting marks the sharing as seen unless `background=true` is
  passed.
- **Permissions.** A member is read-write or read-only, and the list of
  drives says which (`read_only` on each member). Each request is authorized
  against the member's effective access on the target, which also takes
  nested shared folders into account. A refused write answers `403`. A member
  can never trash, destroy or move the drive root; a member who can write
  can rename it.
- **Errors.** The same status covers several situations: `403` for a sharing
  that is not active anymore and for an insufficient access, `404` for a
  missing drive, for a missing document and for a root the stack failed to
  read, whatever the reason. `502` means the owner's instance cannot be
  reached, but only when it is on another stack. The error body has no code
  a client can read.
- **Revocation.** When the owner revokes a member, the owner's instance
  refuses the credentials of that member at once, with a `403`. It tells the
  member's instance with a single request, whose failure is only logged:
  until that request is received, the member's instance keeps the sharing
  active and the drive in its list. When the owner trashes or destroys the
  root of a drive, the sharing is revoked at once, and restoring the root
  does not bring it back. A member who leaves a drive makes it inactive on
  their instance, even when the owner's instance does not answer.
- **Moves across the drive boundary.** `PATCH` only moves inside one drive.
  Moving between a drive and the personal space, or between two drives, goes
  through `POST /sharings/drives/move`. Identifiers are kept only when the
  source and the destination are on the same instance, and the stack that
  receives the request hosts that instance. Otherwise it is a copy followed
  by a deletion of the source, not atomic, and the destination gets new
  identifiers, the date of the move as creation and modification dates, and
  not the metadata of the source. The route takes no destination name and no
  revision, renames silently on a name conflict, and its response only
  describes the moved root.
- **Trash.** Trashing sends the file to the trash of the owner's instance.

## Decision

### 1. Only received drives use the proxied API

A drive owned by the user is a regular directory of their own tree: it stays
synchronized through `/files` as today. Only the drives the user is a member
of are handled as described below.

### 2. Discovery

The list of drives comes from `GET /sharings/drives`, through the
`fetchSharedDrives` method of the `SharingCollection` of cozy-client
(decision 4 for the version). The received drives are the listed drives the
instance does not own. A drive the member has not accepted yet is not
listed, and nothing of it reaches the computer.

The list is read when the remote side starts. While it runs, the client
follows the `io.cozy.sharings` documents with a realtime subscription, and
reads the list again at each event about a drive: the acceptance of a
drive, its end, a change of the rights of the member and a rename all
update that document (see the context). That is how a drive joined, left,
revoked or renamed while the client runs is taken into account, and how the
client learns that the member became read-only or was allowed to write
(decision 10). The stack only accepts that subscription with a permission
on the doctype, and removes the credentials of the sharing from what it
sends. An event sent while the connection is down is not sent again, so the
list is also read again each time the subscription is restored.

A reading of the list that fails changes nothing: the drives stay as they
are, and the list is read again at the next event or restoration. A list
that holds as many drives as the route returns at most may be cut: the
client ends no drive from it. A drive that was revoked while the
notification of the member's instance was lost stays listed: its feed
answers an error (decision 8).

When the list is read again, the drives that ended are handled before the
new ones are represented: a new drive often has the name of the one it
replaces, and it must not get a number because the local document of the
other is still there (decision 3). The creation of the local document of a
drive therefore depends on the removal of a local document with the same
path, compared as the client compares paths on the platform. When that
removal fails, the error is reported as for any local change that fails,
and the creation is postponed until the removal succeeds. `Sync` already
skips the changes that depend on a change that failed and applies them
later, but it has no dependency today between a deletion and an addition at
the same path: this one is added.

The list is kept in memory. It is never fetched to process a single change.

### 3. Drives live in a local `Sharings` folder

The received drives are gathered in a special local folder, at the root of
the synchronized folder. It is called `Sharings`, translated in the locale of
the user's instance, which the client reads from the settings of the
instance. The name is set when the folder is created: the client does not
follow a later change of that locale, which can be added afterwards. The
client creates the folder, and it does not exist on the user's instance.

Each received drive is represented by a folder of the `Sharings` folder. A
drive whose root is a single file (`drive_root_type: file`) is represented
by that file, directly in the `Sharings` folder.

The PouchDB record of that local document stands for the root of the
drive: its remote side is the root on the owner's instance. It stores the
sharing id, the identifier and the name of the root, and the name of the
drive as the list of drives last gave it. The root identifier is the parent
of what is created at the top level of the drive.

The local name of a drive is its name (`rules[0].title`, see the context).
A name the local file system refuses is handled as the name of any remote
document.

A member can have several drives with the same name, and two names can
also be the same on a file system that ignores case. The drive represented
last then gets the first free number after its name, as in `Projet (2)`.
For a drive whose root is a file, the number comes before the extension of
the file. A drive keeps the name it was given: it does not lose its number
when the other drive leaves or is renamed. That number depends on the order
in which the drives are received, so it can differ from one computer to
another, and the Settings app shows the drives without it. Building the
name from the parent directories of the shortcut, when drives had one, was
considered and abandoned (see the alternatives).

When the list of drives gives a drive another name than the one stored in
its record, its local document is renamed, with a number when the new name
is taken, and the record stores the new name. The stack only tries once to
send a new name to the member's instance: a name it fails to send stays the
previous one, on the computer as in Twake Drive, until the next rename.

A local rename of the document of a drive renames the drive: the client
renames the root of the drive with the local name, as any rename inside the
drive (decision 4). The new name of the drive reaches the member's instance
afterwards, if it does (see the context), and the list keeps giving the
previous one until then. Since the client compares the list with the name
stored in the record, and not with the local name, it does not undo the
rename meanwhile, nor when the new name is lost. When the stack refuses the
rename, because the member is read-only or the drive is provisioned for an
organization, it is a refused write (decision 10).

A drive whose root is served by another received drive (nested drives,
decision 5) has no document of its own in the `Sharings` folder: its content
is only found in the folder of the other drive. The `Sharings` folder holds
a link to the local folder of its root instead, so that every drive the
member sees in Twake Drive and in the Settings app has an entry there:

- the link is named like the local document of a drive: the name of the
  drive, with a number when it is taken. A rename of the drive renames the
  link;
- it is a symbolic link on Linux and macOS. On Windows, it is a junction for
  a directory, which needs no administrator rights, and a symbolic link for
  a file, only when the system allows it. When no link can be created, on a
  network share or without the rights, there is none, without an alert: the
  content stays in the folder of the other drive;
- the link is never synchronized and never followed. It is not a document
  created in the `Sharings` folder (decision 6). This needs the client to
  stop following symbolic links (see the prerequisites);
- the client owns the links. Each time it reads the list of drives, and
  each time the root of a nested drive moves, it creates the missing links,
  renames those whose name differs, retargets those whose root moved, and
  removes those that do not stand for a nested drive anymore. It recognizes
  its links by their target. A link the user deletes, renames or moves is
  therefore put back, without an alert: a link holds no content, and
  nothing is propagated;
- when no other received drive serves the root anymore, the link is removed
  before the root is moved into the `Sharings` folder, with the dependency
  between a deletion and an addition at the same path of decision 2. The
  other way round, the link is created once the root is in the folder of
  the other drive;
- when the root is excluded (decision 7) or the drive ends (decision 8), its
  local folder is removed, and so is the link.

Only the local documents of the drives and the links of the nested drives
live in the `Sharings` folder:

- a document created in it, or moved into it, is not propagated, and the
  user is alerted (decision 6);
- the local document of a drive is never linked to another document with the
  same path. Today two folders with the same path are merged into one
  record: the content of a local folder would be sent to the drive. The
  collision is a conflict in which the other document is renamed with the
  conflict suffix, and the drive keeps its name.

A document of the personal space that is already called like the `Sharings`
folder at the root, on the user's instance or locally, is renamed.

### 4. One remote client per drive, writes routed by drive

Each drive gets its own `RemoteCozy`, created with the `driveId` option of
cozy-client, which prefixes every file request with `/sharings/drives/:id`.
All of them use the OAuth client of the desktop app. This requires
cozy-client `60.1.0` at least, the first version with `driveId`; the desktop
client uses `57.2.0` today.

A write is sent to the drive its document belongs to. Documents coming from a
drive feed carry `driveId`; the client keeps it in the remote part of its
metadata, and a document created locally inherits it from its parent folder.
Routing never relies on a path prefix.

A document served by several drives (decision 5) is written through the
first drive of its record: the stack authorizes a write from the access the
member has on the document through all their drives, whatever the drive of
the route.

Every remote write goes through this routing: creation, content overwrite,
metadata update, rename and move inside the drive, trashing, and the reads
they need.

### 5. One changes feed and one sequence per drive

A single `RemoteWatcher` reads every feed, the personal one and one per
drive, each with the client of its drive (decision 4). It analyses the
changes of all the feeds together and feeds the same pipeline and the same
PouchDB as today.

The sequence of the personal feed stays in the current `_local/remoteSeq`
document. The sequences of the drives are stored in a new document,
`_local/remoteSeqs`, that maps each drive to its sequence. No migration is
needed, and a client that goes back to an older version finds the sequence
of the personal feed where it left it: it does not start again from an
initial fetch. PouchDB does not list `_local` documents, so the replication
done when a migration rewrites records copies both documents by their
identifiers: with one document for all the drives, it does not need the list
of drives.

The stack hides the paths of the owner's instance: the paths of a drive feed
start with the name of the drive root. The desktop client replaces that first
segment with the local path of the folder of the drive, whose place and name
do not depend on it (decision 3). A rename or a move of the root on the
owner's instance therefore changes nothing locally through the feed: a
rename reaches the client as a new name of the drive, which renames the
folder of the drive (decision 3), and the records of its content move with
it. The client keeps the name of the root in the record of the local
document of the drive, and updates it when the root comes in the feed: the
path of a document on the owner's instance can then be rebuilt from its
record. See the prerequisites.

The replacement is done by the client of the drive (decision 4), on every
document it returns: those of the feed, the answers to writes and the
content listings. The rest of the client only sees, and stores in its
records, paths located in the member's tree, as it does for the personal
space. It already rewrites the stored remote path from the local one after
a move, which keeps holding for a drive.

No request to a drive takes a path. The check that the parent of a locally
deleted document still exists on the remote side, done by path today, is
done by identifier for a drive: the client would otherwise need the current
name of the root on the owner's instance.

Two paths do not start at the root of the drive:

- a path in the trash of the owner (`/.cozy_trash/...`). It is never
  replaced with a local path, and the document is handled as trashed, as in
  the personal feed. The stack serves it for the root, and possibly its
  content, when the owner trashes the root while the feed is read. Trashing
  the root also revokes the sharing (decision 8). A document trashed inside
  the drive comes as a deletion, as any document that leaves it;
- a missing path, when the stack could not read the root of the drive. The
  client builds the path from the parent of the document and its name. The
  parent is the local document of the drive when the document is at the top
  level, otherwise the record of the parent or a directory received in the
  same round. When the parent cannot be found, the round fails as it does
  when a feed does not answer (decision 8): skipping the document would lose
  its change.

The root of a drive comes in its feed as a document: it is the remote side
of the local document of the drive (decision 3), found by its identifier,
and its replaced path is the path of that local document. The client
creates nothing for it. The root identifier is what the client gives as the
parent of a document created or moved at the top level of the drive.

When the root is a single file, that file is the only document of the feed.
The client applies its changes to the local file of the drive (decision 3),
and replaces its whole path with the local path of that file.

A deletion received from the feed of a drive is applied only to a record
that belongs to that drive. The watcher compares the sharing id stored in the
local record with the drive of the feed, since the deletion itself does not
say where the document was. A deletion for a document unknown to the client,
or known in another feed, is ignored.

The feed of a drive is read in batches. The deletions for a document unknown
to the client make most of it (see the consequences): they are dropped from
each batch as it is read, instead of being kept in memory until the whole
feed is read. A document is unknown when it has no record. The client can
tell it as soon as it receives the deletion: the feeds are read and their
changes merged under the lock of PouchDB, as today, so no record gets a
remote identifier meanwhile. One case remains: a document that is deleted
while the feed is read can come in a batch, then as a deletion in a later
one. The client therefore keeps one change for each identifier of a feed,
the last one it received: the deletion replaces the document received before
it. When that document has a record, the deletion is applied. When it has
none, the deletion is dropped like any other, and the document is never
created locally.

Drives can be nested: a member can receive a drive and another one whose root
lies inside the first. The documents of the inner drive then come in both
feeds, with the same identifiers. The client keeps one record for each of
them, with one local path and the list of the drives that serve it:

- the beginning of a path received from a feed is replaced by the local path
  of the root of that drive, wherever it is. The root of the inner drive is
  known from the feed of the outer one, so both feeds give the same local
  path, the most complete one;
- a known document that comes in the feed of another drive, with the local
  path it already has, adds that drive to its record: it is not a move. With
  another local path, it was moved, even when its deletion is not read yet:
  the feeds are not read at the same instant, so the deletion can come in a
  later round. The drive it left stays in its record until that deletion is
  read;
- a deletion received from a feed removes that drive from the record, and the
  document is deleted locally only when no drive serves it anymore;
- the root of a drive is in the `Sharings` folder only when no other received
  drive serves it. It is moved locally, with its content, when that changes,
  and its link in the `Sharings` folder follows (decision 3).

A move across feeds is seen as a deletion in the feed of the source and a
change or a creation in the feed of the destination, in no set order. The
changes of all the feeds are therefore fetched together and reconciled before
any of them is merged. The feeds are read in parallel, and nothing is merged
until every feed has answered: without one of them, a deletion could be
applied while its other half is in the missing feed. Realtime events and the
clock trigger such a round, not the reading of a single feed, and the
sequences are saved once the changes of the round are merged.

Reconciling means looking, across feeds, for the two halves of one move:

- By identifier first. A document moved between two drives of the same owner
  keeps its identifier when the stack that moves it hosts the instance of the
  owner. The deletion and the change then become a move, for a file and for a
  directory.
- By creation date then, as a best effort. In the other cases the document
  gets a new identifier, and a move between a drive and the personal space is
  always in that case, as the two are on different instances. A deleted
  document and a created document are the two halves of a move when they have
  the same creation date and a second attribute confirms it:
  - for a file, the same checksum, or an old version of the created file with
    the checksum and the size of the deleted one. The latter is a file that
    was modified after its move: the stack always keeps the first version of
    a file;
  - for a directory, the same name.

  This needs the stack to keep the creation date across such a move. See the
  prerequisites.

The creation date alone does not make a pair. A file uploaded by the desktop
client gets its local modification date as creation date, so unrelated files
can share it. The candidates are the deleted documents and the documents the
client knows under a deleted directory, which the feed does not always emit
one by one. A file whose content was changed locally and is not synchronized
yet is a candidate too, with the checksum of its last synchronized version,
which its record keeps: paired, it is moved locally, and its local content
is then sent to the document created in the destination. A document moved
or renamed locally, and not synchronized yet, is not a candidate.

A remote deletion left without a pair never sends to the trash a local
document with changes that are not synchronized yet, in a drive as in the
personal space. Its record is dissociated from the deleted document: the
local document stays where it is and is sent again as a new one. The same
holds for a document that only exists locally, and for the directories that
hold such documents when their own deletion comes: they are kept, and
created again on the remote side. Today only a remote trashing keeps a file
changed locally. A document destroyed on the remote side is trashed locally
whatever its local changes, and so is the content of a destroyed directory:
a move done by copy destroys its source, which would make that case common.

A document moved locally across the boundary of a drive belongs to its
destination as soon as it is moved, before the move is sent. Its deletion,
read in the feed of the place it left, is not applied to it. The stack
deletes the source when it completes that move, possibly after the client
stopped waiting for its answer, and another member can delete it before the
move is sent: the client cannot tell the two apart, and the local document is
kept in both cases. Its record forgets the identifier of the deleted source
and the pending move. The document becomes a creation at its destination:
the client looks for the document the stack created there as described in
decision 9, in the listing of the parent directory, by its name then by the
creation date of the source and, for a file, its checksum. It links the
local document to the one it finds, and sends it when none is found. The
same holds for the content of a moved directory.

Reading the old versions of a file is part of the round, as the listing
below.

When several pairs are confirmed for one document, the client prefers the
same name, then parent directories with the same name, then the order of the
paths. A pair becomes a local move, followed by a download when the content
changed. A deletion and a creation left without a pair are applied as such.

Under a paired directory, a deleted child and a created child with the same
name are paired without any other condition: the child is a descendant of the
move, followed by a download when its content differs. The other children
follow the rules above.

When a directory is not paired, the new directory is created, the paired
files are moved into it, and the old directory is deleted afterwards with
what was not paired: `Sync` already applies the deletion of a parent after
the move of a child out of it.

When no pair is found, the content is still not downloaded if a local file
has the same checksum: the client applies the creation by copying it, even
when the remote deletion of that file is known but not applied yet.

A directory that enters a drive does not bring its files in the feed. The
client reuses the content fetching it already has for directories included
again in the synchronization: a directory unknown to the client that appears
in a drive feed and is not newly created has its content listed, and so do
its sub-directories. The listing uses the paginated directory route of the
drive. The directories waiting for their content are handled drive by drive,
each with the client of its drive. The listing is part of the round: when it
fails, the round fails as it does when a feed does not answer (decision 8).

Realtime for a drive uses `/sharings/drives/:id/realtime` with
`background=true`, so that synchronizing does not mark a sharing as seen.

### 6. The drive roots and the `Sharings` folder are protected

A member cannot trash or destroy the root of a drive, and the local folder
that stands for it is the only access to its content. A local deletion of
that folder is not propagated, and neither are the deletions of the
documents it contained that come with it: nothing is trashed on the drive.
The client does not fetch the folder and its content again on its own: the
interface shows an alert with an action that does it, which leaves the user
free to restore the folder from the trash of their computer instead. The
same holds for the local file of a drive whose root is a file.

The local document of a drive stays in the `Sharings` folder, and the
`Sharings` folder itself is not to be renamed or moved. Such a local change
is not propagated, and the client does not undo it on its own, so that
nothing is done behind the user's back: the interface shows an alert with an
action that undoes the change. The same holds for a document moved into the
`Sharings` folder (decision 3). For a document created in it, there is
nothing to undo: the alert tells the user to take the document out of the
folder, named as it is on their computer, since it is not synchronized
there. A local deletion of the `Sharings` folder is handled as the deletion
of every drive it holds: nothing is propagated, and nothing is fetched again
before the user asks for it in the alert. The client then creates the
`Sharings` folder again before it creates the drives in it.

The root of a drive that lies inside another received drive (decision 5) is
protected in the same way where it is: its local deletion and its local move
are not propagated, and the user is alerted. The stack would accept them
through the other drive, and trashing that root revokes the drive for all
its members. A folder that contains such a root is not protected: the stack
has no rule for it, so its local deletion is propagated like the deletion of
any folder, and the inner drive ends (decision 8). The link of such a drive
in the `Sharings` folder is not protected: the client puts it back, as
described in decision 3.

The desktop client never makes the user leave a drive. Leaving is done from
Twake Drive.

### 7. All drives are synchronized, exclusions live in a dedicated doctype

Every accepted drive is synchronized without any action from the user.

`not_synchronized_on` cannot carry the exclusions of a drive. It only exists
on the directories of the personal tree, and the folders of a drive, its
root included, are documents of the owner's instance, where the choices of
each member have no place. Exclusions are therefore stored in a dedicated
doctype on the user's instance that holds, for each OAuth client, what it
does not synchronize. The client reads and writes it through a cozy-client
collection, the user sets it from the Settings app, and the stack filters
the content of the changes feeds with it: the client does not remove
documents from a feed by itself. `not_synchronized_on` keeps working for
the desktop versions that do not know the doctype: its routes rely on the
doctype, and the stack keeps writing the field on the directories of the
personal tree. See the prerequisites.

An exclusion always targets a folder: a directory of the personal tree, or a
folder served by a received drive, its root included. Excluding a drive is
excluding its root folder, so a drive whose root is a file cannot be
excluded. An exclusion names a folder and the instance of its owner, not a
drive: with nested drives (decision 5), the same folder can be served by
several drives, and it is filtered from each of their feeds.

The stack filters the feed of a drive on the member's side: the member does
not rely on the owner's instance to apply its exclusions. The member's stack
asks the owner for the current paths of the excluded folders, through a
route that returns them in one call, and filters the response it relays.
Nothing of an excluded folder reaches the computer through a changes feed,
and an exclusion applies as soon as it is created. Realtime events are not
filtered, as today.

The list of drives does not take the exclusions into account: the client
does not represent a drive whose root it excludes, and does not watch its
feed.

Excluding or including a folder of a drive modifies the exclusions document
and no file document: no changes feed emits anything at that moment. The
client therefore follows the changes of its exclusions document, for the
personal tree as for the drives: it subscribes to the realtime events of
that document while it runs, and reads the document when it starts, to catch
up with the changes made while it was stopped. An event sent while the
connection is down is not sent again, so the document is also read again
each time the subscription is restored, like the list of drives (decision
2). The stack only accepts a realtime subscription from a client that can
read the doctype, which is why the client needs a permission on it. It does
not read `not_synchronized_on` anymore, and does not tell a directory
included again by its revision, as it does today: that field is only kept
for the older clients, and for an instance that does not have the flag of
the doctype (decision 11). When an exclusion is added, it trashes the local
folder as described in decision 10, with the local changes that were not
synchronized yet: they are not sent, and they are kept until the user
empties the trash. Nothing is propagated. When that folder is the root of a
drive, the client also stops watching its feed. When an exclusion is
removed, it fetches the folder again with its content, as it is on the
remote side: what was trashed is not brought back. For the root of a drive,
it represents the drive again and starts watching its feed.

### 8. Remote changes wait for every drive

Remote changes are merged only when every feed has answered (decision 5).
When the feed of a drive does not answer, because the owner's instance cannot
be reached, the round fails with an error that is not fatal: nothing is
merged, the local content is kept, and the round is run again at the next
realtime event or, at the latest, a minute later. The remote changes of the
personal space and of the other drives are held meanwhile. This does not
follow the handling of other `5xx` answers, which alert the user about an
unknown error: errors carry the feed they come from, and the interface says
which drive is waited for. Excluding that drive (decision 7) is the way to go
on without it.

While the remote watcher is in error, local changes are not sent either, as
today: they are recorded and sent once the synchronization is unblocked.
Today that happens as soon as the watcher is started again, before the
result of its round is known. The revision of a document protects it from a
remote change the client has not received, but not from a change on its
parent or its children, and a drive can stay unreachable for a long time.
Local changes should therefore wait for a round that succeeded: this is the
last step of the delivery (see the consequences), and the design holds
without it.

A drive the client has no access to anymore does not make the round fail. The
client learns it in one way: the drive is not in the list of drives anymore
(decision 2). That is the case when the member leaves it, when the owner
revokes the member or ends the drive, and when the owner trashes its root:
the sharing document of the member becomes inactive, and its realtime event
makes the client read the list again.

All the documents of that drive are then marked as deleted in the round. They
take part in the reconciliation like any deletion: a document that was moved
to another drive or to the personal space is moved locally, a document that
another drive still serves is kept (decision 5), and the rest is removed.
This is also what happens when the owner trashes the root of the drive,
since that revokes the sharing.

An error of the feed of a drive never ends that drive. The stack answers
`403` or `404` for a sharing that ended, but also when it fails to read the
root of the drive or to find the owner's instance: ending a drive on such an
answer could trash its local content because of an outage. These answers
make the round fail, as when the feed does not answer. That is also the case
of a revocation whose notification was lost (see the context): the drive is
still listed and its feed keeps answering an error. The interface then shows
an alert that names the drive and tells the user to leave it from Twake
Drive when they cannot open it there anymore, or to contact the support when
leaving is not offered. It is not the message of a drive that is waited for:
the user has something to do. Leaving the drive makes it inactive on the
member's instance, even when the owner already revoked the member: the drive
then ends as described above. Excluding the drive (decision 7) lets the
synchronization go on without it.

Leaving a drive, whether the member left it, was revoked or the sharing
ended, thus removes the local folder of the drive and its content. Nothing is
propagated to the drive. The folder is trashed as described in decision 10,
with the local changes that were not synchronized yet: they are not sent to
the drive.

Today any remote watcher error blocks the whole synchronization until it is
retried, and a `403` on a changes feed is fatal. A `403` on the feed of a
drive is not fatal anymore; on the personal feed it keeps its meaning.

### 9. Moves across the drive boundary use the move route

A local move between the personal space and a drive, or between two drives,
is propagated with `POST /sharings/drives/move` (see the context). The
client needs the route to accept a destination name. It records the
document the route returns in place of the moved one.

The documents under a moved directory get new identifiers too, which the
response does not give, and a move that fails midway leaves some of them in
the source. So the client does not rely on the request alone: once it is
sent, it goes through every document under the moved directory, and through
the directory itself when the request failed. For each one, it first asks
for the source by its identifier:

- The source is gone: the document was moved. The client looks for it in
  the destination: it lists the parent directory by its identifier, since
  no request to a drive takes a path (decision 5), and looks for the name
  of the document there. It takes the one it finds for the moved document
  when it has the creation date of the source and, for a file, its
  checksum. Its record then takes that document. When no document has that
  name, or when the one that has it is another document, the client looks
  in the same listing for a document with the creation date of the source
  and, for a file, its checksum, whatever its name: the stack gave it
  another name because the name was taken, and the client applies that
  name locally, as described below. When none is found either, the
  document becomes a creation at its destination and is sent (decision 5).
- The source is still there, and the moved document is found in the
  destination in the same way: the copy was done, not the deletion. A file
  is deleted from the source. A directory is linked to the one of the
  destination, the client goes through its content, and the directory is
  then deleted from the source if it is empty. A source directory that is
  not empty, because another member added a document to it meanwhile, is
  kept: the client records it as a remote directory it has just received,
  so that it is created again locally, with what it holds, and linked to
  the remote one.
- The source is still there, and the moved document is not in the
  destination: the client asks for its move, and records the document the
  route returns.

A path alone does not tell that a document is the moved one, since another
member may have created one with that name: this is why the creation date
and the checksum are compared. See the prerequisites.

When the name is taken in the destination, the stack gives the moved
document another name, as in `Reports (2)`. A name taken locally never gets
there, since the operating system merges or refuses such a move. It can be
taken on the remote side only: by a directory the client excludes, or by a
document created since the last round. The client then applies the name the
route returned as a remote rename, and renames the local document. It needs
the response to describe the document that was moved, and not the one that
had its name. See the prerequisites.

Such a move is a copy followed by the deletion of the source. The source is
destroyed, not sent to the trash, as for every move done by copy today: it
comes in its feed as a deletion. The clients that did not send the move pair
that deletion with the creation in the destination (decision 5). The client
that sent it has nothing to pair: its records hold the identifiers of the
documents of the destination, so their creation is a document it already
has, and the deletion is for an identifier it no longer knows. A deletion
read before its record is updated is not applied (decision 5). When the move
fails midway, the destination keeps what was copied, and the client
completes the move document by document, as described above, without sending
the move of the directory again.

The route answers when the move is done. Running large moves as a job, with
a progress and a way to resume them (cozy-stack#4928), is left for later,
after this design is implemented: it changes how the client follows a move
and how the other members see it, which this record does not settle.

### 10. A refused write is reported to the user

The list of drives says, for each drive, whether the member is read-only. A
document can be served by several nested drives, and the member can write it
when one of them lets them. The client knows these drives for each document
(decision 5), so it knows where the member cannot write.

The local documents the member cannot write are not protected on the file
system. Setting them read-only was considered and abandoned: it only stops
the change of the content of a file on Windows, where creating, renaming
and deleting still go through, and the client would have to lift it around
each of its own writes. Notes were read-only on the disk until 2020, and
lifting that protection before a write raced with the write itself, which
sent old metadata to the Cozy: it was removed then. The user is told after
the fact instead, as soon as a write is refused.

No conflict copy is created where the member cannot write, as its creation
would be refused. A conflict between a local change and a remote change is
settled for the remote side when the remote change is merged, whether the
local change was already refused or not sent yet. For a content, the remote
content is downloaded first, then a copy of the local version is sent to the
trash, then the downloaded content replaces the local one. The local file is
never missing, and a download that fails leaves it as it was, without a copy
in the trash: a download tried again does not send one more copy each time.
That local change leaves the alert of the drive.

The list of drives is only in memory, so it is missing between the start of
the client and its first reading. A conflict found meanwhile is settled as
if the member could write, with a conflict copy as in the personal space:
its creation is refused where the member cannot write, and it then enters
the alert of the drive. The rights are not stored to cover that case: rights
that changed while the client was stopped would settle a conflict for the
remote side by mistake, and send to the trash a version that could have been
sent.

The client still sends a local change made where the member cannot write, and
lets the stack decide: the rights may have changed since the list of drives
was read. The rename of the local document of a drive is such a change: it
renames the root of the drive (decision 3). The stack also refuses it,
whatever the rights of the member, for a drive managed by another app, such
as a drive provisioned for an organization. That refusal has a code of its
own (see the prerequisites): it enters the alert of the drive with a message
that says so, and it is never tried again, since it will never be accepted.
"Retry" does not send it, and "Undo" brings the name of the drive back. When
the stack answers `403` to a write inside a drive, the local change is kept
and the interface shows an alert saying the user is not allowed to modify
that drive. There is one alert for each drive, the one that refused the
write, whatever the number of changes refused there, so that many changes
refused at once do not show as many alerts. It gives the local folder of the
drive and that number, and does not list the documents. A change that is
accepted, cancelled or settled by a remote change leaves the alert, which
goes away when none is left. A `403` in the personal space keeps an alert of
its own. The alert is announced by the notification the client already shows
for its alerts, one for all of them. The member may be granted the right to
write afterwards, so a refused change is tried again, as a `403` is today,
but every 10 minutes instead of every 10 seconds: this delay applies to
every `403`, in the personal space as well. The changes that do not depend
on a refused one are synchronized meanwhile. The alert offers two actions,
which apply to all the changes refused in the drive. "Retry" sends them
again right away, without waiting for the next attempt. "Undo" cancels them
by bringing each document back to its remote state. It does not give up the
synchronization of a change while leaving the local document as it is:

| Refused local change | What the action does |
| --- | --- |
| Content modified | The version of the drive is downloaded, then a copy of the local version is trashed and the downloaded content replaces the local one |
| Renamed or moved | The document goes back to its name and place |
| Deleted | The document is downloaded again |
| Created | The document is trashed |

Trashing means the trash of the operating system and, when it cannot be used,
the system folder of the desktop client (cozy-desktop#2529). No conflict copy
is created and nothing is left in place: both would be local documents the
client cannot synchronize either.

"Undo" applies these changes itself, in an order that leaves a document as
it was before the action when one of them fails. The alert then stays with
its two actions for the changes that were not cancelled, and the user can
use "Undo" again. A directory deleted locally is the exception: its content
is downloaded file by file, so a failure leaves a part of it, and using
"Undo" again goes on from there. When the remote document does not exist
anymore, there is no remote state to go back to: a document that was
modified, renamed, moved or created locally is trashed, and for a document
that was deleted locally the change just leaves the alert.

### 11. The feature is behind instance flags

The client is updated on its own, while the stack it talks to may not have
what this design relies on. The whole feature therefore depends on two flags
of the instance, read like the other flags of the client: from the instance,
and from the local configuration for tests. They are read when the
synchronization starts. A change of a flag is taken into account at the next
start, not while the client runs.

The client keeps the values of the two flags it last read from the instance.
When that reading fails, as when the client starts offline, it uses them:
the drives are only frozen when the instance answered without a flag. Today
a reading that fails cannot be told from an instance without any flag.

`settings.partial-desktop-sync.doctype.enabled` is the flag of the
exclusions doctype (decision 7). It is set once the stack of the instance
has the doctype, and it is read by the desktop client and by the Settings
app. With it, both use the doctype. The client also needs the permission on
the doctype: until it has it, it stays on `not_synchronized_on`. Without the
flag, both use `not_synchronized_on` as they do today, which the stack keeps
in step with the doctype: removing the flag takes them back to it. This flag
can be set before the drives are synchronized, since the doctype also holds
the exclusions of the personal tree.

`desktop.shared-drives.enabled` is the flag of the drives. It is only set on
an instance whose stack has every cozy-stack prerequisite of this record,
and once the cozy-desktop, cozy-client and cozy-settings prerequisites are
released. None of them is optional: without one of them, for instance, the
stack still creates the shortcuts of the drives, a move across the boundary
of a drive destroys what changed in its source or is not paired, or a refused
write cannot be told from an ended sharing. The code of the client can be
released before them, with the flag left unset. An owner on another stack may
still lack them (see the consequences). The flag is also only set once the
cost of reading the feeds has been measured on the instance of a real
organization, for a member of several of its drives (see the consequences).
The drives are only synchronized when the instance has both flags: excluding
a drive is the way to go on without a drive that does not answer (decision
8), and it needs the doctype. The client also needs the permission to read
`io.cozy.sharings`, to follow the rights of the member (decision 2). It asks
for it with the permission on the exclusions doctype, in one consent, so it
has both or none. Until it has them, it behaves as it does without the flag,
even on an instance that has both flags: that is the case of a client that
was already connected, until the user accepts the new permissions
(cozy-desktop#2522). In the rest of this decision, the flag is set when both
flags are and the client has these permissions, and it is removed when one
of these conditions is not met anymore. The Settings app offers the drives
and their folders for exclusion with both flags only. The flags are set for
an instance, not for a device: with both, Settings also offers the drives
for a device whose desktop client is too old to synchronize them, where
excluding them has no effect.

Without the flag, the client behaves as it does today: the drives are not
represented, and there is no `Sharings` folder. The stack removes the
shortcuts of the drives whatever the flag (see the prerequisites): a client
that synchronized them as `.url` files receives their deletion in the
personal feed, as for any file.

When the flag is removed after it was set, the drives are frozen. The client
stops reading their feeds and keeps their sequences, and it ignores the
`Sharings` folder: nothing is synchronized there, nothing is removed from
the disk, and the PouchDB records of the drives are kept as they are. The
interface tells the user that the shared drives are not synchronized for
now, and that the changes made in the `Sharings` folder meanwhile will be
sent when the synchronization resumes: the client otherwise looks up to
date, and a user could delete what looks like a dead copy.

When the flag is set again, the synchronization of the drives resumes as
after a stop of the client. The feeds are read from the sequences that were
kept, so the changes made on the drives in the meantime are applied locally.
The initial scan of the `Sharings` folder reports the local changes made in
the meantime, which are sent to the drives: a file deleted locally is
trashed on its drive. A file changed on both sides is a conflict, as today.
The local document of each drive is found again with its sharing id. The
list of drives is read again: a drive that is not listed anymore ends as in
decision 8, a drive renamed in the meantime is renamed locally, and a drive
received in the meantime is represented. A drive the member left and joined
again in the meantime has the same sharing id: it is the same drive, and its
synchronization resumes from the sequence that was kept. The feed of a drive
is the feed of the files of the owner's instance, filtered on the drive, so
its sequences do not depend on the member.

Freezing relies on the ignored paths of the client, which are not safe today
for a path that was already synchronized: a deletion is recorded for its
documents, at the next start on Linux and Windows, and when a document is
deleted locally on every platform, and it is never sent afterwards. The
client must stop recording these deletions before a drive can be frozen (see
the prerequisites).

The flags do not cover a drive whose owner is on another stack, which may
not have what this design relies on either.

## Prerequisites

This design relies on work tracked outside this record.

| Issue | Subject | Needed by |
| --- | --- | --- |
| [cozy-stack#5359](https://github.com/linagora/cozy-stack/issues/5359) | The stack serves drive documents to a member with paths that start at the drive root | Decision 5 |
| [cozy-stack#5655](https://github.com/linagora/cozy-stack/issues/5655) | No shortcut is created for a shared drive, pending or accepted, and the existing ones are removed | Decisions 2, 3, 8 and 11 |
| [twake-drive#4743](https://github.com/linagora/twake-drive/issues/4743) | Twake Drive shows the invitations to shared drives without their shortcut, which the stack waits for before it stops creating them | Decisions 2, 3, 8 and 11 |
| [cozy-stack#5555](https://github.com/linagora/cozy-stack/issues/5555) | The move route accepts a destination name | Decision 9 |
| [cozy-stack#5557](https://github.com/linagora/cozy-stack/issues/5557) | The move route returns the moved directory when its name was already taken | Decision 9 |
| [cozy-stack#5635](https://github.com/linagora/cozy-stack/issues/5635) | A move done by copy does not destroy what changed in the source meanwhile: each document is deleted from the source once it is copied | Decision 9 |
| [cozy-stack#5392](https://github.com/linagora/cozy-stack/issues/5392) | A document moved between instances keeps its dates and its metadata | Decisions 5 and 9 |
| [cozy-stack#5573](https://github.com/linagora/cozy-stack/issues/5573) | The changes feed of a drive hides the files blocked by the antivirus from a desktop client | Decision 5 |
| [cozy-stack#5711](https://github.com/linagora/cozy-stack/issues/5711) | The member's stack validates the documents it relays from another stack, their path first | Decision 5 |
| [cozy-stack#5712](https://github.com/linagora/cozy-stack/issues/5712) | The changes feed of a drive does not send a file as a deletion when the stack could not read its parent directory | Decision 5 |
| [cozy-stack#5556](https://github.com/linagora/cozy-stack/issues/5556) | The errors of the drive routes carry a code a client can read, a drive managed by another app included | Decision 10 |
| [cozy-desktop#2529](https://github.com/cozy-labs/cozy-desktop/issues/2529) | A local document that cannot be trashed is moved to a system folder instead of being deleted | Decisions 7, 8 and 10 |
| [cozy-desktop#2528](https://github.com/cozy-labs/cozy-desktop/issues/2528) | The client never follows a symbolic link of the synchronized folder | Decision 3 |
| [cozy-desktop#2546](https://github.com/cozy-labs/cozy-desktop/issues/2546) | A synchronized path that becomes ignored keeps its records: no local deletion is recorded for its documents | Decision 11 |
| [cozy-stack#5360](https://github.com/linagora/cozy-stack/issues/5360) | A route lets an OAuth client update its scope and revokes its previous tokens | Decision 7 |
| [cozy-desktop#2522](https://github.com/cozy-labs/cozy-desktop/issues/2522) | A connected desktop client obtains new permissions after an update, with the classic flow and with OIDC | Decision 7 |
| [cozy-stack#5622](https://github.com/linagora/cozy-stack/issues/5622) | A route of a drive returns several documents in one call, for the paths of the excluded folders | Decision 7 |
| [cozy-stack#5470](https://github.com/linagora/cozy-stack/issues/5470) | The stack filters changes feeds with a dedicated exclusions doctype, on the member's side for the feed of a drive | Decision 7 |
| [cozy-client#1872](https://github.com/linagora/cozy-client/issues/1872) | A cozy-client collection for that doctype | Decision 7 |
| [cozy-desktop#2523](https://github.com/cozy-labs/cozy-desktop/issues/2523) | The desktop client reads, writes and follows its exclusions with that collection | Decision 7 |
| [cozy-settings#931](https://github.com/linagora/cozy-settings/issues/931) | The Settings app configures exclusions with that collection, drives included | Decision 7 |

The whole work is tracked by the story
[twake-drive#4034](https://github.com/linagora/twake-drive/issues/4034).

The desktop client keeps its permissions from the day it was connected: the
scope is requested at authorization and kept as is when a token is refreshed.
Existing installations therefore need cozy-desktop#2522 before they can read
the new doctype.

## Consequences

- The client opens one changes feed, one cozy-client instance and one
  websocket per received drive, in addition to the personal ones.
- A drive whose feed fails suspends the whole synchronization, local changes
  included, until it answers or the user excludes it. This includes a drive
  whose revocation did not reach the member's instance: the client does not
  end it by itself, and the user has to leave it from Twake Drive.
- The name of a drive is the same for all its members, and a rename the
  stack fails to send leaves the previous name until the next one.
- Two drives with the same name get local numbers that depend on the order
  in which they are received: a drive can have another local name on
  another computer, and the Settings app shows both under the same name.
- A user whose instance loses one of the flags keeps a `Sharings` folder
  that is not synchronized anymore, until the flag comes back (decision 11).
- A drive whose owner is on another stack is synchronized like the others,
  even when that stack does not have the work listed in the prerequisites:
  the flags describe the member's instance only. Nothing detects this case,
  and the behavior of such a drive is not guaranteed. One part of it is
  caught: the member's stack makes a request fail when a document it relays
  is not valid (cozy-stack#5711), so a stack that sends paths which do not
  start at the root of the drive makes the feed of that drive fail, and the
  interface names the drive (decision 8).
- A nested drive has a link in the `Sharings` folder only where the client
  can create one: not on a network share on Windows, and not for a drive
  whose root is a file when Windows does not allow symbolic links. Its
  content is then only reached through the folder of the other drive.
- The client and the Settings app keep the code that relies on
  `not_synchronized_on` next to the one that relies on the doctype, as long
  as the flag of the doctype exists.
- A move between instances is paired only when its deletion and its creation
  are read in the same round. The stack deletes each document from the
  source once it is copied, and a directory once it is empty, so a move
  that lasts longer than a round is seen in parts. A round read in the
  middle of it gives the state of the remote side at that time: the
  directory is created in the destination, the files already copied are
  moved into it, the others stay where they are, and the directory of the
  source is deleted in a later round, once its own deletion comes. The
  feeds are not read at the same instant, so a file copied and deleted
  between the reading of two feeds is only seen in one of them. When its
  creation is read first, it is copied locally without download, and its
  source goes to the trash in the next round. When its deletion is read
  first, the local file goes to the trash and is downloaded in the next
  round. Nothing is lost, and this is accepted for now.
- The stack holds no lock on a move, and goes on with it after the client
  that asked for it disconnected (cozy-stack#5705). When the request of a
  move is cut while the stack is still copying, the client completes the
  move (decision 9) while the stack goes on with it: a document can be
  moved by both, and end twice in the destination, once under another
  name. Two members who move the same directory at the same time are in
  the same case. Nothing is lost, and this is accepted for now.
- PouchDB gains a document for the sequences of the drives, with no
  migration of the remote sequence, and records gain the drive they belong
  to.
- Going back to a version of the client without shared drives support is not
  supported: nothing can be added to older versions to make them handle the
  local folders of the drives.
- Each call to a drive feed returns the activity of the whole instance of the
  owner: the stack filters it, and every document that is not or no longer
  in the drive comes as a deletion the client ignores. A round reads one
  feed per drive, so a member of several drives of the same owner reads
  that activity once per drive. Drives provisioned for an organization all
  live on the instance of the organization: a member of many of them reads
  the activity of the organization as many times at each round. This can
  be costly, and is accepted for now. A possible future improvement is one
  feed per owner's instance, serving every drive the member has there.
- cozy-client has to be upgraded by three major versions (decision 4), to
  handle as a step of its own.
- The work can be delivered in small steps, each reviewable on its own:
  a creation applied before the deletion of a file with the same checksum,
  and the local copy of a file whose deletion is not applied yet; several
  feeds in the watcher and the sequences of the drives; the round over every
  feed and its reconciliation; drive discovery and the local folder; routed
  writes; user-facing messages; local changes sent only after a round that
  succeeded.
- The tests gain a second instance, the owner of the drives: integration
  tests and scenarios use a received drive, with its owner on the same stack
  first (cozy-desktop#2537), then on another stack (cozy-desktop#2557),
  where the stack of the member relays the requests instead of handling
  them.
- The interface gains an alert for refused writes, with an action to try
  again and an action to restore the remote state, and an alert for the
  local changes the `Sharings` folder does not accept, with its action to
  undo them, and an alert for a drive whose feed answers an error.
- A refused write that stays makes each cycle of `Sync` read again the local
  changes that follow it: the sequence of the local changes does not go past
  a change that failed, as today. The changes already applied are read and
  left out, in the local database only, and no request is sent for them.
  This cost is accepted: the alert of the refused write lets the user undo
  the change, which ends it.

## Alternatives considered

- **Unified changes feed.**
  [cozy-stack#5559](https://github.com/linagora/cozy-stack/pull/5559)
  proposed one changes feed for the personal files and every received drive,
  read with a single cursor: the client would have kept one sequence, and the
  stack would have reconciled the feeds. It was abandoned because it adds a
  lot of complexity to the stack. Decisions 5 and 8 describe the design kept
  instead: one feed per drive, read together and reconciled by the client.
- **Local names built from the path of the shortcut.** To tell apart drives
  with the same name, the local name of a drive could carry a suffix made of
  the first character of each parent directory of its shortcut, as in
  `Projet (A-B)`. It was abandoned: the local folder would be renamed when
  the shortcut is moved or one of its parents is renamed, the suffix is hard
  to read and still collides, a name typed by the user would get the suffix
  back, and the client would have to follow the parents of each shortcut.
  Decision 3 keeps the name of the drive, with a number on a collision.

## References

- cozy-stack `docs/shared-drives.md` and `docs/sharing-design.md`
- cozy-stack `docs/adr/003-adr-org-drive-sharing-policy.md`
- cozy-stack `docs/adr/009-adr-org-drive-provisioning.md`