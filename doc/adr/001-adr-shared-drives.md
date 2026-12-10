# ADR: Shared drives support

## Status

Draft

## Date

2026-11-23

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
  instance, owned and received. Each one gives the sharing id, the owner, the
  members, `drive_root_type` (`directory` or `file`) and the id of the root on
  the owner's instance (`rules[0].values[0]`).
- **Shortcut.** For each received drive, the stack creates a shortcut file
  `<title>.url` at the root of the recipient's personal space. Its id is
  stored in the sharing (`shortcut_id`), and it appears in the personal
  `/files/_changes` feed like any other file. The stack destroys it when the
  sharing is revoked, by the member or by the owner.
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
  active, its shortcut, and the drive in its list. When the owner trashes or
  destroys the root of a drive, the sharing is revoked at once, and
  restoring the root does not bring it back.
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
(decision 4 for the version). It is read when the remote side
starts, and read again when a drive shortcut is created, modified or deleted
in the personal changes feed. That is how a drive joined, left or revoked
while the client runs is taken into account. A drive that was revoked while
its shortcut stays is known from the answer of its feed (decision 8).

The list is kept in memory. It is never fetched to process a single change.

### 3. A drive is a local folder where its shortcut is

The shortcut of a received drive is replaced, on the local side, by a folder
with the same name without the `.url` extension, at the place of the shortcut
in the personal tree (the root by default). The synchronized folder then
matches what the user sees in Twake Drive.

The PouchDB record of that local document keeps the identifier of the
shortcut, and stores the sharing id and the identifier of the drive root on
the owner's instance. The shortcut identifier is used for what happens in the
personal space; the root identifier is the parent of what is created at the
top level of the drive. Moving or renaming the local document moves or
renames the shortcut in the personal space; it changes nothing on the owner's
instance.

A drive whose root is a single file (`drive_root_type: file`) follows the
same rule with a file: the shortcut is replaced locally by that file.

A document called like the drive, next to its shortcut, would map to the same
local path. The stack forbids it (see the prerequisites), which does not
cover the documents that existed before, the file systems that ignore case,
nor a local document that is not synchronized yet. The client therefore
follows two rules:

- the folder of a drive is never linked to an existing document. Today two
  folders with the same path are merged into one record: the content of a
  local folder would be sent to the drive;
- the collision is a conflict, and the other document is the one renamed
  with the conflict suffix. The folder of the drive keeps the name of its
  shortcut.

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

Every remote write goes through this routing: creation, content overwrite,
metadata update, rename and move inside the drive, trashing, and the reads
they need.

### 5. One changes feed and one sequence per drive

A single `RemoteWatcher` reads every feed, the personal one and one per
drive, each with the client of its drive (decision 4). It analyses the
changes of all the feeds together and feeds the same pipeline and the same
PouchDB as today.

The remote sequences are stored in a single document, `_local/remoteSeqs`,
that maps each feed to its sequence. A migration moves the existing
`_local/remoteSeq` to the personal feed, so that existing installations do
not start again from an initial fetch. PouchDB does not list `_local`
documents, so the replication done when a migration rewrites records copies
the sequence by its identifier: with one document for all the feeds, it does
not need the list of drives.

The stack hides the paths of the owner's instance: the paths of a drive feed
start with the name of the drive root. The desktop client replaces that first
segment with the local path of the folder of the drive and makes no other use
of it, since the place and the name of that folder come from the shortcut
(decision 3). A rename or a move of the root on the owner's instance
therefore changes nothing locally. When the member moves or renames the
shortcut, the personal feed reports the change of the shortcut, the client
handles it as a move of the folder of the drive, and the records of its
content move with it. See the prerequisites.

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
  round fails as it does when a feed does not answer (decision 8): skipping
  the document would lose its change.

The root of a drive comes in its feed as a document. The client recognizes
it by the root identifier stored in the record of the local document of the
drive (decision 3) and creates nothing for it. That identifier, and not the
one of the shortcut, is what the client gives as the parent of a document
created or moved at the top level of the drive.

When the root is a single file, that file is the only document of the feed.
The client applies its changes to the local file that replaces the shortcut
(decision 3), and replaces its whole path with the local path of that file.

A deletion received from the feed of a drive is applied only to a record
that belongs to that drive. The watcher compares the sharing id stored in the
local record with the drive of the feed, since the deletion itself does not
say where the document was. A deletion for a document unknown to the client,
or known in another feed, is ignored.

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
one by one. A document with local changes that are not synchronized yet is
not a candidate.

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

### 6. The drive root is protected

A member cannot trash or destroy the root of a drive, and the local folder
that stands for it is the only access to its content. A local deletion of
that folder is not propagated, and neither are the deletions of the
documents it contained that come with it: nothing is trashed on the drive,
and the folder and its content are fetched again. The same holds for the
local file of a drive whose root is a file: its deletion is not propagated,
and the file is downloaded again.

The desktop client never makes the user leave a drive. Leaving is done from
Twake Drive.

### 7. All drives are synchronized, exclusions live in a dedicated doctype

Every accepted drive is synchronized without any action from the user.

`not_synchronized_on` cannot carry the exclusions of a drive. It only exists
on directories, while the shortcut of a drive is a file, and the directories
of a drive are documents of the owner's instance, where the choices of each
member have no place. Exclusions are therefore stored in a dedicated doctype
on the user's instance that holds, for each OAuth client, what it does not
synchronize. The client reads and writes it through a cozy-client collection,
the user sets it from the Settings app, and the stack filters the content of
the changes feeds with it: the client does not remove documents from a feed
by itself. `not_synchronized_on`
keeps working for the desktop versions that do not know the doctype. See the
prerequisites.

This is delivered in two steps:

1. Directories of the personal tree and received drives as a whole. The feed
   of an excluded drive is not watched and its folder does not exist locally.
   The stack removes the shortcut of an excluded drive from the personal
   feed, as it does for the content of an excluded directory, so the client
   has nothing to turn into a folder.
2. Folders inside a received drive. The exclusion says which drive the folder
   belongs to, and the member's stack filters the feed of that drive, which
   it relays as it is today (cozy-stack#5470).

In both steps, excluding or including modifies the exclusions document and no
file document. No changes feed emits anything at that moment, and the client
can no longer tell a directory included again by its revision, as it does
today. The client therefore follows the changes of its exclusions document.
When an exclusion is added, it removes the local folder and, for a drive,
stops watching its feed. When an exclusion is removed, it fetches the folder
again with its content; for a drive, it reads the list of drives again,
fetches the shortcut and starts watching the feed.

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
client learns it in two ways:

- The shortcut of the drive is destroyed, which the personal feed reports.
- The feed of the drive answers with the error code that says the sharing
  ended or the member was revoked. That is the case of a revocation whose
  notification was lost (see the context): the shortcut stays and the drive
  is still listed. This answer ends the drive only when the personal feed
  answered in the same round. The two feeds are requested from the member's
  instance with the same token: when the client itself was revoked or lost
  its permissions, the personal feed fails too, that error is handled as it
  is today, and no local content is removed.

A `403` or a `404` without that code does not end a drive. The stack also
answers them when it fails to read the root of the drive or to find the
owner's instance: the round fails, as when the feed does not answer.

All the documents of that drive are then marked as deleted in the round. They
take part in the reconciliation like any deletion: a document that was moved
to another drive or to the personal space is moved locally, and the rest is
removed. As long as the shortcut exists and the feed keeps answering that
way, the client does not create the folder of the drive again. This is also
what happens when the owner trashes the root of the drive, since that revokes
the sharing.

Leaving a drive, whether the member left it, was revoked or the sharing
ended, thus removes the local folder of the drive and its content. Nothing is
propagated to the drive. The folder is trashed as described in decision 10,
with the local changes that were not synchronized yet: they are not sent to
the drive.

Today any remote watcher error blocks the whole synchronization until it is
retried, and a `403` on a changes feed is fatal. The client needs an error
code from the stack to tell these cases apart: the status alone does not.
See the prerequisites.

### 9. Moves across the drive boundary use the move route

A local move between the personal space and a drive, or between two drives,
is propagated with `POST /sharings/drives/move` (see the context). When the
moved documents get new identifiers, the client records them in place of the
old ones. It needs the route to accept a destination name and the revision of
the source, to refuse a name conflict, and to return the identifiers of every
moved document. See the prerequisites.

### 10. A refused write is reported to the user

The list of drives says whether the member is read-only, but a read-only
member can still be read-write in a nested shared folder. The client
therefore does not refuse a write by itself: it sends it and lets the stack
decide.
When the stack answers `403` to a write inside a drive, the local change is
kept and the interface shows an error saying the user is not allowed to
modify that document. The change is not retried in a loop, as a `403` is
today. The error offers a quick action that brings the document back to its
remote state:

| Refused local change | What the action does |
| --- | --- |
| Content modified | The local version is trashed, then the version of the drive is downloaded |
| Renamed or moved | The document goes back to its name and place |
| Deleted | The document is downloaded again |
| Created | The document is trashed |

Trashing means the trash of the operating system and, when it cannot be used,
the system folder of the desktop client (cozy-desktop#2529). No conflict copy
is created and nothing is left in place: both would be local documents the
client cannot synchronize either.

## Prerequisites

This design relies on work tracked outside this record.

| Issue | Subject | Needed by |
| --- | --- | --- |
| [cozy-stack#5359](https://github.com/linagora/cozy-stack/issues/5359) | The stack serves drive documents to a member with paths that start at the drive root | Decision 5 |
| [cozy-stack#5558](https://github.com/linagora/cozy-stack/issues/5558) | The stack forbids a document called like a shared drive next to its shortcut | Decision 3 |
| [cozy-stack#5555](https://github.com/linagora/cozy-stack/issues/5555) | The move route accepts a destination name and a revision, refuses name conflicts and returns the new identifiers | Decision 9 |
| [cozy-stack#5557](https://github.com/linagora/cozy-stack/issues/5557) | The move route returns the moved directory when its name was already taken | Decision 9 |
| [cozy-stack#5567](https://github.com/linagora/cozy-stack/issues/5567) | A document moved between instances keeps its dates and its metadata | Decision 5 |
| [cozy-stack#5573](https://github.com/linagora/cozy-stack/issues/5573) | The changes feed of a drive hides the files blocked by the antivirus from a desktop client | Decision 5 |
| [cozy-stack#5556](https://github.com/linagora/cozy-stack/issues/5556) | The errors of the drive routes carry a code a client can read | Decisions 8 and 10 |
| [cozy-desktop#2529](https://github.com/cozy-labs/cozy-desktop/issues/2529) | A local document that cannot be trashed is moved to a system folder instead of being deleted | Decision 10 |
| [cozy-stack#5360](https://github.com/linagora/cozy-stack/issues/5360) | A route lets an OAuth client update its scope and revokes its previous tokens | Decision 7 |
| [cozy-desktop#2522](https://github.com/cozy-labs/cozy-desktop/issues/2522) | A connected desktop client obtains new permissions after an update, with the classic flow and with OIDC | Decision 7 |
| [cozy-stack#5470](https://github.com/linagora/cozy-stack/issues/5470) | The stack filters changes feeds with a dedicated exclusions doctype, the shortcut of an excluded drive included | Decision 7 |
| [cozy-client#1872](https://github.com/linagora/cozy-client/issues/1872) | A cozy-client collection for that doctype | Decision 7 |
| [cozy-desktop#2523](https://github.com/cozy-labs/cozy-desktop/issues/2523) | The desktop client reads and writes exclusions with that collection | Decision 7 |
| [cozy-settings#931](https://github.com/linagora/cozy-settings/issues/931) | The Settings app configures exclusions with that collection, drives included | Decision 7 |
| [cozy-desktop#2532](https://github.com/cozy-labs/cozy-desktop/issues/2532) | The desktop client follows its exclusions document for the folders of a drive | Decision 7, second step |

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
  included, until it answers or the user excludes it.
- A move between instances is paired only when its deletions and its
  creations are read in the same round. The stack copies the whole content of
  a directory before it deletes the source, so a move that lasts longer than
  a round is seen as creations, then as deletions: the content is copied
  locally, without download, and the source goes to the trash afterwards.
  This is accepted for now.
- PouchDB needs a migration for the remote sequence, and records gain the
  drive they belong to.
- Going back to a version of the client without shared drives support is not
  supported: nothing can be added to older versions to make them handle the
  local folders of the drives.
- Each call to a drive feed returns the activity of the whole instance of the
  owner, mostly as deletions the client ignores.
- cozy-client has to be upgraded by three major versions (decision 4), to
  handle as a step of its own.
- The work can be delivered in small steps, each reviewable on its own:
  a creation applied before the deletion of a file with the same checksum,
  and the local copy of a file whose deletion is not applied yet; several
  feeds in the watcher and the sequence migration; the round over every feed
  and its reconciliation; drive discovery and the local folder; routed
  writes; user-facing messages; local changes sent only after a round that
  succeeded.
- The interface gains an error for refused writes, with its action to restore
  the remote state.

## Alternatives considered

- **Unified changes feed.**
  [cozy-stack#5559](https://github.com/linagora/cozy-stack/pull/5559)
  proposed one changes feed for the personal files and every received drive,
  read with a single cursor: the client would have kept one sequence, and the
  stack would have reconciled the feeds. It was abandoned because it adds a
  lot of complexity to the stack. Decisions 5 and 8 describe the design kept
  instead: one feed per drive, read together and reconciled by the client.

## References

- cozy-stack `docs/shared-drives.md` and `docs/sharing-design.md`
- cozy-stack `docs/adr/003-adr-org-drive-sharing-policy.md`
- cozy-stack `docs/adr/009-adr-org-drive-provisioning.md`