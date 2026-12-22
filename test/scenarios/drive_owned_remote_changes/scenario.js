/* @flow */

/*:: import type { Scenario } from '..' */

module.exports = ({
  side: 'remote',
  drives: [{ name: 'Team', owner: 'user', recipients: { peer: 'read-write' } }],
  init: [
    { ino: 1, path: 'Team/' },
    { ino: 2, path: 'Team/dir/' },
    { ino: 3, path: 'Team/moved' },
    { ino: 4, path: 'Team/trashed' },
    { ino: 5, path: 'Team/updated', content: 'initial' }
  ],
  actions: [
    { type: 'mkdir', path: 'Team/new-dir' },
    { type: 'create_file', path: 'Team/dir/created' },
    { type: 'update_file', path: 'Team/updated', content: 'updated' },
    { type: 'mv', src: 'Team/moved', dst: 'Team/dir/moved' },
    { type: 'trash', path: 'Team/trashed' },
    { type: 'create_file', path: 'personal' }
  ],
  expected: {
    tree: [
      'Team/',
      'Team/dir/',
      'Team/dir/created',
      'Team/dir/moved',
      'Team/new-dir/',
      'Team/updated',
      'personal'
    ],
    trash: ['trashed'],
    contents: {
      'Team/updated': 'updated'
    }
  }
} /*: Scenario */)
