/* @flow */

/*:: import type { Scenario } from '..' */

module.exports = ({
  side: 'remote',
  drives: [{ name: 'Team', owner: 'peer', recipients: { user: 'read-only' } }],
  init: [
    { ino: 1, path: 'Sharings/Team/dir/' },
    { ino: 2, path: 'Sharings/Team/moved' },
    { ino: 3, path: 'Sharings/Team/trashed' },
    { ino: 4, path: 'Sharings/Team/updated', content: 'initial' }
  ],
  actions: [
    { type: 'mkdir', path: 'Sharings/Team/new-dir' },
    { type: 'create_file', path: 'Sharings/Team/dir/created' },
    { type: 'update_file', path: 'Sharings/Team/updated', content: 'updated' },
    { type: 'mv', src: 'Sharings/Team/moved', dst: 'Sharings/Team/dir/moved' },
    { type: 'trash', path: 'Sharings/Team/trashed' },
    { type: 'create_file', path: 'personal' }
  ],
  expected: {
    // TODO: expect a `tree` once the client synchronizes received drives
    remoteTree: [
      'Sharings/',
      'Sharings/Team/',
      'Sharings/Team/dir/',
      'Sharings/Team/dir/created',
      'Sharings/Team/dir/moved',
      'Sharings/Team/new-dir/',
      'Sharings/Team/updated',
      // TODO: remove once the stack stops creating this shortcut
      // (cozy/cozy-stack#5655)
      'Team.url',
      'personal'
    ],
    trash: [],
    remoteContents: {
      'Sharings/Team/updated': 'updated'
    }
  }
} /*: Scenario */)
