/* eslint-env mocha */

const { spawnSync } = require('child_process')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const zlib = require('zlib')

const should = require('should')

const SCRIPT = path.resolve(__dirname, '../../../dev/pseudonymize-logs.js')

const JWT = 'eyJhbGciOiJIUzUxMiJ9.eyJzdWIiOiJhbGljZSJ9.c2lnbmF0dXJl'
const REMOTE_ID = '3f2a9c1e5b7d4f6a8c0e2b4d6f8a0c1e'

// Each case writes its `records` in a log file, runs the script on it and
// checks the anonymized records:
//
// - `rewritten`: texts which must not be found anywhere in the output (keys
//   and values).
// - `kept`: texts which must be found somewhere in the output.
// - `check`: optional function receiving the anonymized records (parsed JSON
//   or text lines) for more specific assertions.
//
// To check that a new kind of personal data is rewritten, add a case with a
// record looking like the one found in the logs.
const CASES = [
  /* File and folder names */
  {
    title: 'replaces local and remote path segments with same-shape names',
    records: [
      {
        component: 'Merge',
        msg: 'addFileAsync',
        path: 'Administratif/Impôts 2024/Avis.pdf',
        remote: { path: '/Administratif/Impôts 2024/Avis.pdf' }
      }
    ],
    rewritten: ['Administratif', 'Impôts', '2024', 'Avis'],
    kept: ['.pdf', 'addFileAsync', 'Merge'],
    check: ([record]) => {
      should(shape(record.path)).equal(
        shape('Administratif/Impôts 2024/Avis.pdf')
      )
      should(record.remote.path).equal(`/${record.path}`)
    }
  },
  {
    title: 'replaces Windows ids like their paths',
    records: [{ path: 'Factures\\Mars.pdf', _id: 'FACTURES\\MARS.PDF' }],
    rewritten: ['Factures', 'FACTURES', 'Mars', 'MARS'],
    check: ([record]) => {
      should(record._id).equal(record.path.toUpperCase())
    }
  },
  {
    title: 'replaces macOS and Windows ids like their paths',
    records: [
      {
        path:
          'Documents/Impôts/Straße/Avis.pdf-conflict-2025-03-04T10_00_11.379Z.zip',
        _id: 'Documents/Impôts/Straße/Avis.pdf-conflict-2025-03-04T10_00_11.379Z.zip'
          .normalize('NFD')
          .toUpperCase()
      },
      { path: 'Factures\\.DS_Store', _id: 'FACTURES\\.DS_STORE' }
    ],
    rewritten: ['Impôts', 'IMPO', 'Straße', 'STRASSE', 'Avis', 'AVIS'],
    kept: [
      'DOCUMENTS/',
      '.PDF-CONFLICT-2025-03-04T10_00_11.379Z.ZIP',
      '\\.DS_STORE'
    ],
    check: ([mac, windows]) => {
      should(mac._id).equal(mac.path.normalize('NFD').toUpperCase())
      should(windows._id).equal(windows.path.toUpperCase())
    }
  },
  {
    title: 'replaces ids made of digits like their paths',
    records: [
      { path: '2024', _id: '2024' },
      { path: 'Factures/2024', _id: 'FACTURES/2024' }
    ],
    rewritten: ['2024'],
    check: ([folder, child]) => {
      should(folder._id).equal(folder.path)
      should(child._id).equal(child.path.toUpperCase())
    }
  },
  {
    title: 'keeps the Unicode normalization of names',
    records: [
      { path: 'Été/Noël.txt'.normalize('NFD') },
      { path: 'Été/Noël.txt'.normalize('NFC') }
    ],
    rewritten: ['Été'.normalize('NFD'), 'Été', 'Noël'.normalize('NFD'), 'Noël'],
    check: ([nfd, nfc]) => {
      should(nfd.path).equal(nfd.path.normalize('NFD'))
      should(nfd.path).not.equal(nfd.path.normalize('NFC'))
      should(nfc.path).equal(nfd.path.normalize('NFC'))
    }
  },
  {
    title: 'replaces names in messages whatever their Unicode normalization',
    records: [
      { path: 'Été/Noël.txt'.normalize('NFD') },
      { msg: 'Cannot upload Été/Noël.txt'.normalize('NFC') },
      { path: 'Hôtel'.normalize('NFC') },
      { msg: 'Cannot read Hôtel'.normalize('NFD') }
    ],
    rewritten: [
      'Été'.normalize('NFD'),
      'Été',
      'Noël'.normalize('NFD'),
      'Noël',
      'Hôtel'.normalize('NFD'),
      'Hôtel'
    ],
    kept: ['Cannot upload', 'Cannot read'],
    check: ([nfdPath, nfcMessage, nfcPath, nfdMessage]) => {
      should(nfcMessage.msg).equal(
        `Cannot upload ${nfdPath.path.normalize('NFC')}`
      )
      should(nfdMessage.msg).equal(
        `Cannot read ${nfcPath.path}`.normalize('NFD')
      )
    }
  },
  {
    title: 'keeps special characters of names',
    records: [{ path: '#Projet (copie) 🚀/To-Do_list v2.txt' }],
    rewritten: ['Projet', 'copie', 'To-Do', 'list'],
    check: ([record]) => {
      should(shape(record.path)).equal(
        shape('#Projet (copie) 🚀/To-Do_list v2.txt')
      )
    }
  },
  {
    title: 'keeps extensions and conflict suffixes',
    records: [
      { path: 'Rapport annuel.pdf-conflict-2025-03-04T10_00_11.379Z.zip' }
    ],
    rewritten: ['Rapport', 'annuel'],
    kept: ['.pdf-conflict-2025-03-04T10_00_11.379Z.zip']
  },
  {
    title: 'keeps the script of names',
    records: [{ path: 'Фото/写真/Ελλάδα' }],
    rewritten: ['Фото', '写真', 'Ελλάδα'],
    check: ([record]) => {
      const [cyrillic, han, greek] = record.path.split('/')
      should(cyrillic).match(/^\p{Script=Cyrillic}{4}$/u)
      should(han).match(/^\p{Script=Han}{2}$/u)
      should(greek).match(/^\p{Script=Greek}{6}$/u)
    }
  },
  {
    title: 'replaces names in messages when they are found in paths',
    records: [
      { path: 'Clients/Durand Immobilier/devis.odt' },
      {
        msg: 'Cannot upload Clients/Durand Immobilier/devis.odt: quota exceeded'
      }
    ],
    rewritten: ['Clients', 'Durand Immobilier', 'devis'],
    kept: ['Cannot upload ', '.odt: quota exceeded'],
    check: ([file, message]) => {
      should(message.msg).containEql(file.path)
    }
  },
  {
    title: 'replaces names only found in messages after a known folder',
    records: [
      {
        msg:
          'Recopy /home/alice/Twake/Photos/Été 2026/PXL_20260524_010554333.mp4 -> /home/alice/Twake/Photos/Été 2026/PXL_20260524_010554333_copy.mp4',
        path:
          '/home/alice/Twake/Photos/Été 2026/PXL_20260524_010554333_copy.mp4'
      },
      { msg: 'Cannot read Photos/Mes vidéos (1)/Vacances (2): ENOENT' },
      { msg: "Missing 'Photos/Plage, soleil.jpg', skipping" }
    ],
    rewritten: [
      'Photos',
      'Été',
      'PXL',
      '20260524',
      'Mes vidéos',
      'Vacances',
      'Plage',
      'soleil'
    ],
    kept: [
      'Recopy /home/',
      '/Twake/',
      '.mp4 -> /home/',
      '): ENOENT',
      "Missing '",
      ".jpg', skipping"
    ],
    check: ([copy]) => {
      should(copy.msg).endWith(copy.path)
    }
  },
  {
    title: 'replaces names in diffs',
    records: [
      {
        path: 'Clients/Dupont.pdf',
        oldpath: 'Clients/Durand.pdf',
        diff: [
          {
            kind: 'E',
            path: ['local', 'path'],
            lhs: 'Clients/Durand.pdf',
            rhs: 'Clients/Dupont.pdf'
          }
        ]
      }
    ],
    rewritten: ['Clients', 'Durand', 'Dupont'],
    check: ([record]) => {
      should(record.diff[0].path).deepEqual(['local', 'path'])
      should(record.diff[0].lhs).equal(record.oldpath)
      should(record.diff[0].rhs).equal(record.path)
    }
  },

  /* Absolute paths, errors and stack traces */
  {
    title: 'replaces user names in home directories',
    records: [
      {
        syncPath: '/home/alice/Twake',
        configPath: 'C:\\Users\\alice\\.twake-desktop',
        msg: 'Now watching /home/alice/Twake'
      }
    ],
    rewritten: ['alice'],
    kept: [
      '/home/',
      '/Twake',
      'C:\\Users\\',
      '\\.twake-desktop',
      'Now watching'
    ]
  },
  {
    title: 'replaces user names with spaces in home directories',
    records: [
      {
        syncPath: 'C:\\Users\\Jean Dupont\\Twake',
        err: {
          name: 'Error',
          message: 'boom',
          stack:
            'Error: boom\n    at sync (C:\\Users\\Jean Dupont\\AppData\\Local\\Programs\\twake-desktop\\resources\\app.asar\\core\\sync\\index.js:42:7)'
        }
      },
      { msg: 'Missing /Users/Jean Dupont is gone' }
    ],
    rewritten: ['Jean', 'Dupont'],
    kept: [
      'at sync (C:\\Users\\',
      '\\AppData\\Local\\Programs\\',
      'resources\\app.asar\\core\\sync\\index.js:42:7)',
      ' is gone'
    ],
    check: ([record, message]) => {
      const user = record.syncPath.split('\\')[2]
      should(record.err.stack).containEql(`C:\\Users\\${user}\\AppData`)
      should(message.msg).equal(`Missing /Users/${user} is gone`)
    }
  },
  {
    title: 'replaces names in system errors',
    records: [
      {
        err: {
          code: 'ENOENT',
          syscall: 'open',
          path: '/home/alice/Twake/Clients/Durand.pdf',
          message:
            "ENOENT: no such file or directory, open '/home/alice/Twake/Clients/Durand.pdf'"
        }
      }
    ],
    rewritten: ['alice', 'Clients', 'Durand'],
    kept: ['ENOENT: no such file or directory, open', '/Twake/', '.pdf'],
    check: ([record]) => {
      should(record.err.message).containEql(record.err.path)
    }
  },
  {
    title: 'replaces user names in stack traces but keeps the code location',
    records: [
      {
        err: {
          name: 'Error',
          message: 'boom',
          stack:
            'Error: boom\n    at sync (/home/alice/.local/twake/resources/app.asar/core/sync/index.js:42:7)'
        }
      }
    ],
    rewritten: ['alice'],
    kept: ['Error: boom', 'resources/app.asar/core/sync/index.js:42:7']
  },
  {
    title: 'keeps system and Twake Desktop folders',
    records: [
      {
        syncPath: 'C:\\Users\\alice\\Documents\\Twake',
        rulesFilePath: 'C:\\Users\\alice\\.twake-desktop\\syncignore',
        path: '.system-tmp-twake-desktop/.DS_Store'
      },
      // `Cozy` is also a user folder here
      { path: 'Cozy/notes.txt', oldpath: 'Cozy Drive/notes.txt' },
      { msg: 'Recopy C:\\Users\\alice\\Cozy Drive\\notes.txt' }
    ],
    rewritten: ['alice', 'Cozy/'],
    kept: [
      'Documents\\Twake',
      '.twake-desktop\\syncignore',
      '.system-tmp-twake-desktop/.DS_Store',
      'Cozy Drive\\'
    ]
  },

  /* Domains, URLs and network */
  {
    title: 'replaces the user part of instance domains',
    records: [
      {
        cozyUrl: 'https://alice.mycozy.cloud',
        msg:
          'Cozy URL https://alice.mycozy.cloud redirects to https://alice.twake.app'
      }
    ],
    rewritten: ['alice'],
    kept: ['https://', '.mycozy.cloud', '.twake.app', 'redirects to'],
    check: ([record]) => {
      should(record.msg).containEql(record.cozyUrl)
    }
  },
  {
    title: 'keeps app slugs of instance subdomains',
    records: [
      {
        url: 'https://drive.alice.cozy.works/#/folder',
        noteUrl: 'https://alice-notes.cozy.works/#/n/42'
      }
    ],
    rewritten: ['alice'],
    kept: [
      'https://drive.',
      '.cozy.works/#/folder',
      '-notes.cozy.works/#/n/42'
    ],
    check: ([record]) => {
      const nested = record.url.split('.')[1]
      const flat = record.noteUrl.split('//')[1].split('-')[0]
      should(nested).equal(flat)
    }
  },
  {
    title: 'replaces paths in URL parameters',
    records: [
      {
        reqUrl:
          'https://alice.mycozy.cloud/files/metadata?Path=%2FClients%2FDurand%2Ffacture.pdf&Type=file'
      }
    ],
    rewritten: ['alice', 'Clients', 'Durand', 'facture'],
    kept: ['/files/metadata?Path=%2F', '.pdf&Type=file']
  },
  {
    title: 'replaces custom domains and email addresses',
    records: [
      {
        fqdn: 'cloud.durand-avocats.fr',
        msg: 'Webfinger lookup for alice.martin@durand-avocats.fr'
      }
    ],
    rewritten: ['cloud', 'durand-avocats', 'alice.martin'],
    kept: ['.fr', 'Webfinger lookup for']
  },
  {
    title: 'replaces machine and device names',
    records: [{ hostname: 'alice-laptop', deviceName: 'PC de Alice' }],
    rewritten: ['alice-laptop', 'PC de Alice', 'Alice'],
    check: ([record]) => {
      should(shape(record.deviceName)).equal(shape('PC de Alice'))
    }
  },
  {
    title: 'replaces device names given as OAuth client names',
    records: [
      {
        msg: 'loginWithOIDC',
        oauthOptions: { clientName: "Alice Martin's MacBook" }
      },
      { client: { client_name: "Alice Martin's MacBook" } }
    ],
    rewritten: ['Alice', 'Martin', 'MacBook'],
    check: ([login, registration]) => {
      should(shape(login.oauthOptions.clientName)).equal(
        shape("Alice Martin's MacBook")
      )
      should(registration.client.client_name).equal(
        login.oauthOptions.clientName
      )
    }
  },
  {
    title: 'replaces IP addresses but keeps local ones',
    records: [
      {
        proxy: 'http://127.0.0.1:8080',
        err: {
          code: 'ECONNREFUSED',
          address: '192.168.1.42',
          port: 443,
          message: 'connect ECONNREFUSED 192.168.1.42:443'
        }
      }
    ],
    rewritten: ['192.168.1.42'],
    kept: ['127.0.0.1:8080', 'connect ECONNREFUSED ', ':443'],
    check: ([record]) => {
      should(record.err.message).containEql(record.err.address)
    }
  },
  {
    title: 'replaces IPv6 addresses but keeps local ones',
    records: [
      {
        err: {
          code: 'ECONNREFUSED',
          address: '2a01:e0a:1f2:3b40::7',
          port: 443,
          message: 'connect ECONNREFUSED 2a01:e0a:1f2:3b40::7:443'
        }
      },
      {
        proxy: 'http://[2a01:e0a:1f2:3b40::7]:3128',
        host: '[2a01:e0a:1f2:3b40::7]:3128',
        local: 'connect ECONNREFUSED ::1:8080',
        mapped: 'from ::ffff:192.168.1.42'
      }
    ],
    rewritten: ['2a01:e0a', '3b40', '192.168.1.42'],
    kept: [
      'connect ECONNREFUSED ',
      ':443',
      'http://[',
      ']:3128',
      'connect ECONNREFUSED ::1:8080',
      'from ::ffff:'
    ],
    check: ([{ err }, record]) => {
      should(net.isIPv6(err.address)).be.true()
      should(err.message).equal(`connect ECONNREFUSED ${err.address}:443`)
      should(record.proxy).equal(`http://[${err.address}]:3128`)
      should(record.host).equal(`[${err.address}]:3128`)
    }
  },
  {
    title: 'replaces IP addresses in URLs like other IP addresses',
    records: [
      {
        msg: 'Using proxy http://10.0.0.5:3128',
        err: { message: 'connect ECONNREFUSED 10.0.0.5:3128' }
      }
    ],
    rewritten: ['10.0.0.5'],
    kept: ['Using proxy http://', 'connect ECONNREFUSED ', ':3128'],
    check: ([record]) => {
      const proxyIP = record.msg.match(/http:\/\/(.+):3128/)[1]
      should(record.err.message).equal(`connect ECONNREFUSED ${proxyIP}:3128`)
    }
  },
  {
    title: 'replaces hosts with ports like hosts without ports',
    records: [
      { host: 'alice.mycozy.cloud:443', url: 'https://alice.mycozy.cloud' },
      { host: '192.168.1.42:8080', address: '192.168.1.42' }
    ],
    rewritten: ['alice', '192.168.1.42'],
    kept: ['.mycozy.cloud:443', ':8080'],
    check: ([instance, proxy]) => {
      should(`https://${instance.host}`).equal(`${instance.url}:443`)
      should(proxy.host).equal(`${proxy.address}:8080`)
    }
  },
  {
    title: 'replaces proxy credentials',
    records: [
      { msg: 'Using proxy http://alice:s3cret@proxy.durand-avocats.fr:3128' }
    ],
    rewritten: ['alice', 's3cret', 'durand-avocats'],
    kept: ['http://[redacted]@', '.fr:3128']
  },
  {
    title: 'replaces checksums consistently',
    records: [
      {
        md5sum: 'rL0Y20zC+Fzt72VPzMSk2A==',
        local: { md5sum: 'rL0Y20zC+Fzt72VPzMSk2A==' }
      }
    ],
    rewritten: ['rL0Y20zC+Fzt72VPzMSk2A=='],
    check: ([record]) => {
      should(record.md5sum).equal(record.local.md5sum)
      should(shape(record.md5sum)).equal(shape('rL0Y20zC+Fzt72VPzMSk2A=='))
    }
  },
  {
    title: 'replaces checksums of empty files with a marker',
    records: [
      {
        md5sum: '1B2M2Y8AsgTpgAmY7PhCfg==',
        local: { md5sum: 'd41d8cd98f00b204e9800998ecf8427e' }
      }
    ],
    rewritten: ['1B2M2Y8AsgTpgAmY7PhCfg==', 'd41d8cd98f00b204e9800998ecf8427e'],
    check: ([record]) => {
      should(record.md5sum).equal('[empty]')
      should(record.local.md5sum).equal('[empty]')
    }
  },

  /* Secrets */
  {
    title: 'redacts OAuth tokens and secrets',
    records: [
      {
        result: { access_token: JWT, refresh_token: 'r3fr3sh-t0k3n' },
        oauthOptions: {
          clientID: REMOTE_ID,
          clientSecret: 'cl13nt-s3cr3t',
          registrationAccessToken: 'r3g-t0k3n'
        }
      }
    ],
    rewritten: [JWT, 'r3fr3sh-t0k3n', 'cl13nt-s3cr3t', 'r3g-t0k3n'],
    kept: ['[redacted]', REMOTE_ID]
  },
  {
    title: 'redacts tokens in headers, URLs and messages',
    records: [
      {
        msg:
          'GET https://alice.mycozy.cloud/files/_changes?since=42&access_token=s3cr3t',
        headers: { Authorization: 'Bearer abc.def' },
        text: `authenticate with ${JWT}`
      }
    ],
    rewritten: ['s3cr3t', 'abc.def', JWT],
    kept: ['since=42&access_token=[redacted]', 'authenticate with [redacted]']
  },
  {
    title: 'redacts token values but not the words following "token"',
    records: [
      {
        msg: 'Please double check that your authentication token is correct.',
        text: 'Token 9f8e7d6c5b4a',
        basic: 'Authorization: Basic YWxpY2U6czNjcmV0'
      }
    ],
    rewritten: ['9f8e7d6c5b4a', 'YWxpY2U6czNjcmV0'],
    kept: [
      'authentication token is correct.',
      'Token [redacted]',
      'Basic [redacted]'
    ]
  },
  {
    title: 'redacts OAuth codes but keeps error codes',
    records: [
      { msg: 'registration failed', code: 'a7Bc9dE2fG' },
      { err: { code: 'CozyClientRevoked' } },
      { err: { code: 'ERR_INTERNET_DISCONNECTED' } }
    ],
    rewritten: ['a7Bc9dE2fG'],
    kept: ['CozyClientRevoked', 'ERR_INTERNET_DISCONNECTED']
  },
  {
    title: 'redacts proxy passwords',
    records: [
      {
        networkConfig: { 'login-by-realm': 'corp:alice:s3cret' },
        argv: [
          '/opt/Twake Desktop/twake-desktop',
          '--login-by-realm=corp:alice:s3cret'
        ]
      }
    ],
    rewritten: ['s3cret', 'corp:alice'],
    kept: ['--login-by-realm=[redacted]', '/opt/Twake Desktop/twake-desktop']
  },
  {
    title: 'redacts note contents',
    records: [
      {
        note: {
          name: 'Réunion client.cozy-note',
          metadata: {
            title: 'Réunion client',
            content: {
              type: 'doc',
              content: [{ type: 'text', text: 'Ordre du jour' }]
            },
            schema: { nodes: [] }
          }
        }
      }
    ],
    rewritten: ['Réunion', 'client', 'Ordre du jour'],
    kept: ['.cozy-note', '[redacted]']
  },
  {
    title: 'redacts strings logged character by character',
    // winston copies each character of a string given as metadata under its
    // index (e.g. the realtime token).
    records: [Object.assign({ msg: 'authenticate with' }, 'r34lt1m3-t0k3n')],
    kept: ['authenticate with', 'splat'],
    check: ([record]) => {
      should(Object.keys(record)).not.containEql('0')
      should(record.splat).equal('[redacted]')
    }
  },
  {
    title: 'anonymizes serialized configurations',
    records: [
      {
        config: JSON.stringify({
          url: 'https://alice.mycozy.cloud',
          creds: {
            client: { clientSecret: 'cl13nt-s3cr3t' },
            token: { accessToken: 'acc3ss', refreshToken: 'r3fr3sh' }
          }
        })
      }
    ],
    rewritten: ['alice', 'cl13nt-s3cr3t', 'acc3ss', 'r3fr3sh'],
    kept: ['.mycozy.cloud', '[redacted]']
  },

  /* Technical data */
  {
    title: 'keeps error names, codes and HTTP statuses',
    records: [
      {
        err: {
          name: 'FetchError',
          code: 'NeedsRemoteMerge',
          status: 412,
          message:
            '{"errors":[{"status":"412","title":"Precondition Failed","detail":"Invalid revision"}]}'
        }
      }
    ],
    kept: [
      'FetchError',
      'NeedsRemoteMerge',
      '412',
      'Precondition Failed',
      'Invalid revision'
    ]
  },
  {
    title: 'keeps error names but not names of other objects',
    records: [
      { doc: { name: 'Durand Immobilier', status: 'ready' } },
      { doc: { name: 'Projet', code: 'IncompatibleDoc' } },
      { err: { name: 'Projet', message: 'Projet is missing' } },
      { err: { name: 'DirectoryNotFound', message: 'Projet not found' } },
      {
        err: {
          name: 'not_found',
          status: 404,
          message: 'missing',
          reason: 'missing'
        }
      },
      {
        errors: [
          {
            status: '409',
            title: 'Conflict with Durand Immobilier',
            detail: 'Durand Immobilier already exists'
          }
        ]
      }
    ],
    rewritten: ['Durand', 'Immobilier', 'Projet'],
    kept: [
      'IncompatibleDoc',
      'DirectoryNotFound',
      'not_found',
      ' not found',
      'Conflict with ',
      ' already exists'
    ]
  },
  {
    title:
      'keeps technical words of messages but not in paths with the same names',
    records: [
      { path: 'Sync/parent/missing' },
      {
        time: '2025-03-04T09:58:25.101Z',
        level: 40,
        component: 'Sync',
        msg: 'parent missing: Sync/parent/missing'
      }
    ],
    rewritten: ['Sync/parent/missing'],
    kept: ['Sync', 'parent missing: ', '2025-03-04T09:58:25.101Z'],
    check: ([file, message]) => {
      should(message.msg).equal(`parent missing: ${file.path}`)
    }
  },
  {
    title: 'keeps document types, revisions and remote ids',
    records: [
      {
        doc: {
          docType: 'file',
          class: 'image',
          mime: 'image/jpeg',
          size: 1234,
          ino: 42,
          _rev: '3-abc',
          remote: {
            _id: REMOTE_ID,
            _rev: '2-def',
            dir_id: 'io.cozy.files.root-dir'
          }
        }
      }
    ],
    kept: [
      'file',
      'image/jpeg',
      '1234',
      '3-abc',
      REMOTE_ID,
      '2-def',
      'io.cozy.files.root-dir'
    ]
  }
]

const tmpDirs = []

const makeTmpDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pseudonymize-logs-'))
  tmpDirs.push(dir)
  return dir
}

// Runs the script with Node, even from Electron, and returns what it printed.
const runScript = args => {
  const { status, stderr } = spawnSync(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8'
  })
  if (status !== 0) throw new Error(`pseudonymize-logs failed: ${stderr}`)
  return stderr
}

const parseLine = line => {
  try {
    return JSON.parse(line)
  } catch (err) {
    return line
  }
}

const anonymizeRecords = records => {
  const dir = makeTmpDir()
  const input = path.join(dir, 'logs.txt')
  const lines = records.map(r =>
    typeof r === 'string' ? r : JSON.stringify(r)
  )
  fs.writeFileSync(input, `${lines.join('\n')}\n`)

  const outputDir = path.join(dir, 'anonymized')
  runScript(['--output-dir', outputDir, input])

  return fs
    .readFileSync(path.join(outputDir, 'logs.txt'), 'utf8')
    .trimEnd()
    .split('\n')
    .map(parseLine)
}

// Lists the keys and values found in the given value.
const texts = value => {
  if (value != null && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, item]) => [key, ...texts(item)])
  }
  return [String(value)]
}

// Replaces each character with its class to compare pseudonyms with their
// originals.
const shape = text =>
  Array.from(text.normalize('NFC'))
    .map(char => {
      if (/^[a-z]$/.test(char)) return 'a'
      if (/^[A-Z]$/.test(char)) return 'A'
      if (/^[0-9]$/.test(char)) return '0'
      if (/^\p{L}$/u.test(char)) {
        return char === char.toLowerCase() ? 'é' : 'É'
      }
      return char
    })
    .join('')

describe('dev/pseudonymize-logs', function() {
  this.timeout(60000)

  after(() => {
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true })
  })

  describe('records', () => {
    for (const { title, records, rewritten = [], kept = [], check } of CASES) {
      it(title, () => {
        const output = anonymizeRecords(records)
        const outputTexts = texts(output)
        const found = text => outputTexts.some(item => item.includes(text))
        const dump = JSON.stringify(output, null, 2)

        for (const text of rewritten) {
          if (found(text)) {
            throw new Error(
              `${JSON.stringify(text)} was not rewritten:\n${dump}`
            )
          }
        }
        for (const text of kept) {
          if (!found(text)) {
            throw new Error(`${JSON.stringify(text)} was not kept:\n${dump}`)
          }
        }
        if (check) check(output)
      })
    }
  })

  describe('files', () => {
    it('keeps the lines and compression of log files', () => {
      const dir = makeTmpDir()
      const records = [{ path: 'Clients/Durand.pdf' }, { msg: 'Sync done' }]
      const content = records.map(r => `${JSON.stringify(r)}\n`).join('')
      fs.writeFileSync(
        path.join(dir, 'logs.txt.2025-03-04.gz'),
        zlib.gzipSync(content)
      )

      runScript([
        '--output-dir',
        path.join(dir, 'anonymized'),
        path.join(dir, 'logs.txt.2025-03-04.gz')
      ])

      const output = zlib
        .gunzipSync(
          fs.readFileSync(path.join(dir, 'anonymized/logs.txt.2025-03-04.gz'))
        )
        .toString()
      const lines = output.trimEnd().split('\n')
      should(lines).have.length(2)
      should(lines[0]).not.containEql('Durand')
      should(JSON.parse(lines[1])).deepEqual({ msg: 'Sync done' })
    })

    it('uses the same pseudonyms in every file', () => {
      const dir = makeTmpDir()
      fs.writeFileSync(
        path.join(dir, 'logs.txt'),
        `${JSON.stringify({ path: 'Clients/Durand.pdf' })}\n`
      )
      fs.writeFileSync(
        path.join(dir, 'pouchdtree.json'),
        JSON.stringify(['Clients', 'Clients/Durand.pdf'])
      )

      runScript([
        '--output-dir',
        path.join(dir, 'anonymized'),
        path.join(dir, 'logs.txt'),
        path.join(dir, 'pouchdtree.json')
      ])

      const record = JSON.parse(
        fs.readFileSync(path.join(dir, 'anonymized/logs.txt'), 'utf8')
      )
      const tree = JSON.parse(
        fs.readFileSync(path.join(dir, 'anonymized/pouchdtree.json'), 'utf8')
      )
      should(tree).deepEqual([path.posix.dirname(record.path), record.path])
    })

    it('anonymizes lines which are not JSON as text', () => {
      const [line] = anonymizeRecords([
        'Using proxy http://alice:s3cret@proxy.example.com'
      ])
      should(line).startWith('Using proxy http://[redacted]@')
      should(line).not.containEql('alice')
      should(line).not.containEql('example')
    })

    it('never overwrites the given files', () => {
      const dir = makeTmpDir()
      const input = path.join(dir, 'logs.txt')
      fs.writeFileSync(input, '{"msg":"Sync done"}\n')

      should(() => runScript(['--output-dir', dir, input])).throw()
      should(fs.readFileSync(input, 'utf8')).equal('{"msg":"Sync done"}\n')
    })

    it('never overwrites the given files through other paths', () => {
      const dir = makeTmpDir()
      const input = path.join(dir, 'logs.txt')
      fs.writeFileSync(input, '{"msg":"Sync done"}\n')
      const link = path.join(dir, 'link')
      fs.symlinkSync(dir, link, 'junction')

      should(() => runScript(['--output-dir', link, input])).throw()
      should(fs.readFileSync(input, 'utf8')).equal('{"msg":"Sync done"}\n')
    })

    it('derives pseudonyms from a printed or given seed', () => {
      const dir = makeTmpDir()
      const input = path.join(dir, 'logs.txt')
      fs.writeFileSync(input, `${JSON.stringify({ path: 'Clients/Durand' })}\n`)
      const anonymize = (outputName, seedArgs) => {
        const outputDir = path.join(dir, outputName)
        const printed = runScript([
          '--output-dir',
          outputDir,
          ...seedArgs,
          input
        ])
        const output = path.join(outputDir, 'logs.txt')
        return { printed, path: JSON.parse(fs.readFileSync(output)).path }
      }

      const random = anonymize('random', [])
      const seed = random.printed.match(/Seed: ([0-9a-f]{32}) /)
      should(seed).be.ok()

      const same = anonymize('same', ['--seed', seed[1]])
      should(same.path).equal(random.path)
      should(same.printed).containEql(`Seed: ${seed[1]} `)

      const other = anonymize('other', ['--seed', 'another seed'])
      should(other.path).not.equal(random.path)
    })
  })
})
