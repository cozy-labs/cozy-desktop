#!/usr/bin/env node
// This script pseudonymizes Twake Desktop log files so they can be shared (in
// a GitHub issue, with an AI assistant, ...).
//
// Usage:
//
//     $ yarn dev:pseudonymize [--output-dir <dir>] [--seed <seed>] <file>...
//
// Each file is written in the output directory (`./pseudonymized` by default)
// under the same name. Gzipped files (`logs.txt.YYYY-MM-DD.gz`) stay gzipped.
// Files ending with `.json` (e.g. `pouchdtree.json`) are read as a single
// JSON document, the other ones as JSON lines.
//
// Personal data is replaced in the following ways:
//
// - file and folder names, user names, device names and domain labels are
//   replaced with pseudonyms of the same shape: lowercase letters become
//   lowercase letters, uppercase letters become uppercase letters, digits
//   become digits, accented letters become accented letters, letters of other
//   scripts stay in their script and other characters (spaces, punctuation,
//   `#`, emojis...) are kept. NFC names stay NFC and NFD names stay NFD.
// - common extensions and conflict suffixes are kept.
// - pseudonyms are derived from the name and a secret seed: a given name
//   always gets the same pseudonym, whatever its case, in every file of a run
//   so a document can be followed across records and files. The original
//   name cannot be computed back from its pseudonym, nor a guessed name be
//   confirmed without the seed. A random seed is used and printed unless one
//   is given with `--seed`, to get the same pseudonyms in other logs. Never
//   share the seed with the pseudonymized logs.
// - only the user part of instance domains is replaced (e.g. `alice` in
//   `alice.mycozy.cloud` or `alice-drive.mycozy.cloud`).
// - tokens, secrets, passwords and note contents are replaced with
//   `[redacted]`.
//
// Technical data is kept: error names and codes, HTTP statuses, log
// components, document types...
//
// Names are replaced in free text (messages, errors, stack traces) only when
// they were seen in a structured field of the given files and have at least 3
// characters, along with the path segments following them (e.g. the source
// of a copy in `Recopy <source> -> <destination>`). Names which are also
// technical words (words of the logs structure, of the client source code, of
// HTTP status messages or of system error codes) are only replaced as path
// segments, next to a `/` or a `\`. Always review the output before sharing
// it.

const crypto = require('crypto')
const fs = require('fs')
const http = require('http')
const net = require('net')
const os = require('os')
const path = require('path')
const readline = require('readline')
const { pipeline } = require('stream/promises')
const zlib = require('zlib')

const yargs = require('yargs')

// Splits a list of words separated by spaces or new lines.
const wordList = text => text.trim().split(/\s+/)
// Splits a list of names separated by `|` or new lines.
const nameList = text =>
  text
    .split(/[|\n]/)
    .map(name => name.trim())
    .filter(Boolean)

const REDACTED = '[redacted]'
// Secret key of the pseudonyms, set from the `--seed` option.
let pseudonymSeed = null
const MIN_TEXT_NAME_LENGTH = 3

const LOWERCASE_CHARS = Array.from('abcdefghijklmnopqrstuvwxyz')
const DIGIT_CHARS = Array.from('0123456789')
const HEX_DIGITS = Array.from('0123456789abcdef')
const ACCENTED_CHARS = Array.from('àáâãäåçèéêëìíîïñòóôõöùúûüýÿ')
const SCRIPTS = [
  {
    regexp: /^\p{Script=Cyrillic}$/u,
    alphabet: Array.from('абвгдежзийклмнопрстуфхцчшщъыьэюя')
  },
  {
    regexp: /^\p{Script=Greek}$/u,
    alphabet: Array.from('αβγδεζηθικλμνξοπρστυφχψω')
  },
  {
    regexp: /^\p{Script=Arabic}$/u,
    alphabet: Array.from('ابتثجحخدذرزسشصضطظعغفقكلمنهوي')
  },
  {
    regexp: /^\p{Script=Hebrew}$/u,
    alphabet: Array.from('אבגדהוזחטיכלמנסעפצקרשת')
  },
  { regexp: /^\p{Script=Han}$/u, range: [0x4e00, 0x9fa5] },
  { regexp: /^\p{Script=Hiragana}$/u, range: [0x3041, 0x3096] },
  { regexp: /^\p{Script=Katakana}$/u, range: [0x30a1, 0x30fa] },
  { regexp: /^\p{Script=Hangul}$/u, range: [0xac00, 0xd7a3] }
]

// Names which say nothing about the user and help reading the logs: system
// folders, Twake Desktop folders and files, files created by operating
// systems. They are compared in lowercase since ids are uppercased paths on
// macOS and Windows.
const KEPT_NAMES = new Set(
  [
    ...nameList(`
      . | .. | ~
      home | Users | AppData | Local | LocalLow | Roaming | Programs | Temp
      tmp | Program Files | Program Files (x86) | Windows | System32
      var | opt | usr | private | mnt | media | run | snap
      Volumes | Applications | Library | Application Support | Caches | Logs
      Contents | Resources | MacOS
      Desktop | Documents | Downloads | Pictures | Music | Videos | Movies
      Twake | Twake Desktop | Cozy Drive | .twake-desktop | .cozy-desktop
      .system-tmp-twake-desktop | .system-tmp-cozy-desktop
      .system-tmp-cozy-drive | config.json | db | syncignore
      .DS_Store | Thumbs.db | desktop.ini | .directory
    `),
    'Icon\r'
  ].map(name => name.toLowerCase())
)
const KEPT_NAME_REGEXP = /^logs\.txt(?:\.\d{4}-\d{2}-\d{2})?(?:\.gz)?$/i

// Path segments after which everything is application code.
const CODE_FOLDERS = new Set(
  wordList('app.asar app.asar.unpacked node_modules')
)

const KNOWN_EXTENSIONS = new Set(
  wordList(`
    txt md rtf pdf doc docx dot dotx odt ott xls xlsx xlsm ods csv tsv ppt pptx
    odp odg pages numbers key epub tex cozy-note docs-note
    jpg jpeg png gif bmp tif tiff webp heic heif svg ico raw cr2 nef dng psd ai
    xcf mp3 wav flac ogg m4a aac wma mp4 m4v mov avi mkv webm wmv mpg mpeg 3gp
    zip rar 7z tar gz tgz bz2 xz dmg iso
    js ts jsx tsx json xml html htm css py rb go java c h cpp sh bat ps1 yml
    yaml toml ini cfg conf log sql db sqlite
    exe msi app apk deb rpm appimage lnk url desktop ics vcf eml msg ttf otf
    woff tmp part crdownload bak swp lock
  `).map(extension => `.${extension}`)
)
const CONFLICT_REGEXP = /-conflict-\d{4}(?:-\d{2}){2}T(?:\d{2}[_:]?){3}\.\d{3}Z$/i

// Hosts which say nothing about the user.
const KEPT_HOSTS = new Set(
  wordList(`
    localhost github.com api.github.com objects.githubusercontent.com
    desktop-upload.cozycloud.cc errors.cozycloud.cc registry.cozycloud.cc
    manager.cozycloud.cc
  `)
)
// Hosting domains whose subdomains are instances.
const HOSTING_DOMAINS = wordList(`
  mycozy.cloud cozy.works cozy.tools cozy.localhost cozy.wtf cozycloud.cc
  twake.app linagora.com
`)
// App slugs found in instance subdomains.
const KEPT_HOST_LABELS = new Set(
  wordList(`
    www api drive notes docs settings home photos contacts mespapiers store
    passwords mail calendar chat banks
  `)
)
const KEPT_EMAILS = new Set(['support@twake.app', 'support@cozycloud.cc'])
const KEPT_IPS = new Set(wordList('127.0.0.1 0.0.0.0 255.255.255.255 ::1 ::'))

// Object keys whose values are entirely replaced, whatever their type.
const REDACTED_KEYS = new Set(wordList('content schema _readableState'))
// Object keys (lowercased) whose string values are secrets.
const SECRET_KEYS = new Set(
  wordList(`
    token access_token accesstoken refresh_token refreshtoken id_token
    client_secret clientsecret registration_access_token
    registrationaccesstoken code password passphrase secret authorization
    cookie set-cookie signature login-by-realm
  `)
)
// Object keys whose string values are kept as is.
const SAFE_KEYS = new Set(
  wordList(`
    time level component pid class mime type kind sideName side doctype docType
    _rev rev syscall errno status statusCode statusText method slug
    createdByApp appVersion osType osRelease osArch updated_at created_at
    updatedAt createdAt
  `)
)
// Object keys whose string values are local or remote paths.
const PATH_KEYS = new Set(
  wordList(`
    path paths oldpath oldPath newPath expectedPath relPath folderPath
    parentPath ancestorPath syncPath configPath basePath rulesFilePath filePath
    existingFilePath restore_path dest
  `)
)
// Object keys whose string values are document ids, which are paths for local
// documents.
const ID_KEYS = new Set(
  wordList('_id id key keys startkey endkey remoteId remoteIds docId dir_id')
)
// Object keys whose string values are file or folder names.
const FILE_NAME_KEYS = new Set(
  wordList('name title basename filename displayName')
)
// Object keys whose string values are user chosen names. OAuth client names
// are device names.
const WORD_KEYS = new Set(
  wordList('deviceName clientName client_name server_name')
)
// Object keys whose string values are domain names.
const HOST_KEYS = new Set(wordList('hostname fqdn domain instance host'))
// Object keys whose string values are file checksums.
const HASH_KEYS = new Set(wordList('md5sum checksum'))
// MD5 checksums of empty files (base64 and hexadecimal).
const EMPTY_FILE_CHECKSUMS = new Set(
  wordList('1B2M2Y8AsgTpgAmY7PhCfg== d41d8cd98f00b204e9800998ecf8427e')
)
const EMPTY_FILE_CHECKSUM = '[empty]'

// Local ids are paths (uppercased on macOS and Windows), even when they are
// only made of digits (e.g. a `2024` folder).
const OPAQUE_ID_REGEXPS = [
  /^[0-9a-f]{32}$/i,
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,
  /^io\.cozy\./,
  /^_(?:design|local)\//
]
// System error codes (e.g. `ENOENT`) and sync error codes (e.g.
// `NeedsRemoteMerge`), as opposed to OAuth codes.
const ERROR_CODE_REGEXP = /^(?:[A-Z][A-Z0-9_]*|(?:[A-Z][a-z]+)+)$/
const WORD_CHAR_REGEXP = /[\p{L}\p{N}\p{M}]/u
const LETTER_REGEXP = /\p{L}/u

/* Technical words */

// Words of the logs structure (keys, error names and codes, kept values and
// hosts...) are never replaced in free text, even when a file has the same
// name.
const technicalTexts = new Set()
const technicalWords = new Set()

const addTechnicalWords = text => {
  for (const token of text.split(/[^\p{L}\p{N}_-]+/u)) {
    // Identifiers are also split into words (e.g. `NeedsRemoteMerge`)
    const words = token.split(/[_-]+|(?<=\p{Ll})(?=\p{Lu})/u)
    for (const word of [token, ...words]) {
      if (word) technicalWords.add(word.toLowerCase())
    }
  }
}

const rememberTechnicalWords = text => {
  if (technicalTexts.has(text)) return
  technicalTexts.add(text)
  addTechnicalWords(text)
}

const keepTechnical = text => {
  rememberTechnicalWords(text)
  return text
}

// The words of the client source code (log messages, identifiers...), of
// Node's HTTP status messages and error codes are technical words.
const SOURCE_PATHS = [
  'core',
  'gui/js',
  'gui/utils',
  'gui/main.js'
].map(sourcePath => path.join(__dirname, '..', sourcePath))
const rememberSourceWords = () => {
  for (const sourcePath of SOURCE_PATHS) {
    if (!fs.existsSync(sourcePath)) continue
    const files = fs.statSync(sourcePath).isDirectory()
      ? fs
          .readdirSync(sourcePath, { recursive: true })
          .map(file => path.join(sourcePath, file))
      : [sourcePath]
    for (const file of files) {
      if (file.endsWith('.js')) addTechnicalWords(fs.readFileSync(file, 'utf8'))
    }
  }
  Object.values(http.STATUS_CODES).forEach(addTechnicalWords)
  Object.keys(os.constants.errno).forEach(addTechnicalWords)
  ;[...KEPT_HOSTS, ...HOSTING_DOMAINS, ...KEPT_HOST_LABELS].forEach(
    addTechnicalWords
  )
}

/* Pseudonyms */

const pseudonyms = new Map()
const knownNames = new Set()
let knownNamesIndex = null

const randomIntGenerator = name => {
  let counter = 0
  let bytes = Buffer.alloc(0)
  let offset = 0
  return max => {
    if (offset + 4 > bytes.length) {
      bytes = crypto
        .createHmac('sha256', pseudonymSeed)
        .update(`${counter}:${name}`)
        .digest()
      counter += 1
      offset = 0
    }
    const value = bytes.readUInt32BE(offset)
    offset += 4
    return value % max
  }
}

const isAccentedLatin = char => {
  const decomposed = char.normalize('NFD')
  return decomposed.length > 1 && /^[a-z]$/i.test(decomposed[0])
}

const replaceChar = (char, randomInt) => {
  const lowercase = char.toLowerCase()
  const base = Array.from(lowercase).length === 1 ? lowercase : char
  const isUppercase = lowercase !== char
  const pick = alphabet => alphabet[randomInt(alphabet.length)]

  let replacement
  if (/^[a-z]$/.test(base)) {
    replacement = pick(LOWERCASE_CHARS)
  } else if (/^[0-9]$/.test(base)) {
    replacement = pick(DIGIT_CHARS)
  } else if (isAccentedLatin(base)) {
    replacement = pick(ACCENTED_CHARS)
  } else if (/^\p{L}$/u.test(base)) {
    const script = SCRIPTS.find(({ regexp }) => regexp.test(base))
    if (!script) {
      replacement = pick(LOWERCASE_CHARS)
    } else if (script.alphabet) {
      replacement = pick(script.alphabet)
    } else {
      const [min, max] = script.range
      replacement = String.fromCodePoint(min + randomInt(max - min + 1))
    }
  } else {
    return char
  }
  return isUppercase ? replacement.toUpperCase() : replacement
}

// Both Unicode normalizations are remembered since a name found in an NFD
// path (e.g. on macOS) can be written in NFC in a message, or the reverse.
// Each one gets the pseudonym with its own normalization.
const rememberName = name => {
  for (const form of [name.normalize('NFC'), name.normalize('NFD')]) {
    if (form.length >= MIN_TEXT_NAME_LENGTH && LETTER_REGEXP.test(form)) {
      knownNames.add(form)
    }
  }
}

// Expands the characters whose uppercase form is longer (e.g. `ß` and `SS`)
// so an uppercased name gets the uppercased pseudonym, as ids do on macOS and
// Windows.
const expandUppercase = word =>
  Array.from(word)
    .map(char => {
      const uppercase = char.toUpperCase()
      return Array.from(uppercase).length > 1 ? uppercase.toLowerCase() : char
    })
    .join('')

// Replaces each character with one of the same class. The seed ignores the
// case and the Unicode normalization so `Photos`, `PHOTOS` and their NFD
// forms get the same pseudonym, with their own case and normalization.
const pseudonymizeWord = word => {
  if (!word) return word
  rememberName(word)

  let pseudonym = pseudonyms.get(word)
  if (pseudonym == null) {
    const nfc = word.normalize('NFC')
    const expanded = expandUppercase(nfc)
    const randomInt = randomIntGenerator(expanded.toUpperCase().toLowerCase())
    pseudonym = Array.from(expanded)
      .map(char => replaceChar(char, randomInt))
      .join('')
    if (nfc !== word && word.normalize('NFD') === word) {
      pseudonym = pseudonym.normalize('NFD')
    }
    pseudonyms.set(word, pseudonym)
  }
  return pseudonym
}

const splitKnownExtension = name => {
  const dotIndex = name.lastIndexOf('.')
  return dotIndex > 0 &&
    KNOWN_EXTENSIONS.has(name.slice(dotIndex).toLowerCase())
    ? [name.slice(0, dotIndex), name.slice(dotIndex)]
    : [name, '']
}

// Keeps known extensions and conflict suffixes, including the extension
// before the suffix of a file whose extension changed (e.g.
// `report.pdf-conflict-<date>.zip`).
const pseudonymizeName = name => {
  if (!name) return name
  // Kept names are remembered too so free text keeps them whole (e.g.
  // `Cozy Drive` even when `Cozy` is another known name).
  rememberName(name)
  if (KEPT_NAMES.has(name.toLowerCase()) || KEPT_NAME_REGEXP.test(name)) {
    return name
  }

  let [stem, suffix] = splitKnownExtension(name)
  const conflict = stem.match(CONFLICT_REGEXP)
  if (conflict) {
    const [conflictStem, extension] = splitKnownExtension(
      stem.slice(0, conflict.index)
    )
    stem = conflictStem
    suffix = extension + conflict[0] + suffix
  }
  return pseudonymizeWord(stem) + suffix
}

const pseudonymizePath = filePath => {
  let isCode = false
  return filePath
    .split(/([\\/])/)
    .map(segment => {
      if (isCode || segment === '/' || segment === '\\') return segment
      if (/^[A-Za-z]:$/.test(segment)) return segment
      if (CODE_FOLDERS.has(segment.toLowerCase())) {
        isCode = true
        return segment
      }
      return pseudonymizeName(segment)
    })
    .join('')
}

const isIPv4 = host =>
  /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) &&
  host.split('.').every(byte => Number(byte) <= 255)

const isIPv6 = host => net.isIPv6(host)

const isIP = host => isIPv4(host) || isIPv6(host)

const pseudonymizeIPv4 = ip => (KEPT_IPS.has(ip) ? ip : pseudonymizeWord(ip))

// IPv6 addresses seen in the logs, to tell them from their port in messages
// (e.g. `connect ECONNREFUSED 2a01:e0a::7:443`).
const knownIPv6 = new Set()

// Replaces each hexadecimal digit with another one. The IPv4 part of IPv4
// mapped addresses (e.g. `::ffff:192.168.1.42`) is replaced like other IPv4
// addresses.
const pseudonymizeIPv6 = ip => {
  knownIPv6.add(ip.toLowerCase())
  const ipv4 = ip.match(/(?:\d{1,3}\.){3}\d{1,3}$/)
  const prefix = ipv4 ? ip.slice(0, ipv4.index) : ip
  const ipv4Pseudonym = ipv4 ? pseudonymizeIPv4(ipv4[0]) : ''
  if (/^::ffff:$/i.test(prefix)) return prefix + ipv4Pseudonym

  const randomInt = randomIntGenerator(`ipv6:${prefix.toLowerCase()}`)
  const pseudonym = prefix.replace(/[\da-f]/gi, () => HEX_DIGITS[randomInt(16)])
  return (
    (prefix === prefix.toLowerCase() ? pseudonym : pseudonym.toUpperCase()) +
    ipv4Pseudonym
  )
}

const pseudonymizeIP = ip => {
  if (isIPv4(ip)) return pseudonymizeIPv4(ip)
  if (isIPv6(ip) && !KEPT_IPS.has(ip)) return pseudonymizeIPv6(ip)
  return ip
}

// Keeps app slugs of nested (`drive.alice.example`) and flat
// (`alice-drive.example`) instance subdomains.
const pseudonymizeHostLabel = label => {
  if (KEPT_HOST_LABELS.has(label.toLowerCase())) return label
  const flatSubdomain = label.match(/^(.+)-([^-]+)$/)
  if (flatSubdomain && KEPT_HOST_LABELS.has(flatSubdomain[2].toLowerCase())) {
    return `${pseudonymizeWord(flatSubdomain[1])}-${flatSubdomain[2]}`
  }
  return pseudonymizeWord(label)
}

const pseudonymizeHost = host => {
  if (isIP(host)) return pseudonymizeIP(host)
  // IPv6 addresses are bracketed before a port (e.g. `[::1]:8080`)
  const bracketed = host.match(/^\[([^\]]+)\](:\d+)?$/)
  if (bracketed) {
    return `[${pseudonymizeIP(bracketed[1])}]${bracketed[2] || ''}`
  }
  // Ports are kept (e.g. `alice.mycozy.cloud:443`)
  const withPort = host.match(/^(.+)(:\d+)$/)
  if (withPort) return pseudonymizeHost(withPort[1]) + withPort[2]

  const lowercase = host.toLowerCase()
  if (KEPT_HOSTS.has(lowercase) || HOSTING_DOMAINS.includes(lowercase)) {
    return host
  }

  const hostingDomain = HOSTING_DOMAINS.find(domain =>
    lowercase.endsWith(`.${domain}`)
  )
  let labels
  let topLabels
  if (hostingDomain) {
    labels = host.slice(0, -hostingDomain.length - 1).split('.')
    topLabels = [host.slice(-hostingDomain.length)]
  } else {
    labels = host.split('.')
    topLabels = labels.length > 1 ? [labels.pop()] : []
  }
  return labels
    .map(pseudonymizeHostLabel)
    .concat(topLabels)
    .join('.')
}

const pseudonymizeEmail = email => {
  if (KEPT_EMAILS.has(email.toLowerCase())) return email
  const atIndex = email.lastIndexOf('@')
  if (atIndex < 0) return pseudonymizeName(email)
  return `${pseudonymizeWord(email.slice(0, atIndex))}@${pseudonymizeHost(
    email.slice(atIndex + 1)
  )}`
}

/* Free text */

const pseudonymizeQueryValue = value => {
  let decoded = value
  try {
    decoded = decodeURIComponent(value)
  } catch (err) {
    // Keep the raw value
  }

  let pseudonym
  if (decoded.startsWith('acct:')) {
    pseudonym = `acct:${pseudonymizeEmail(decoded.slice(5))}`
  } else if (decoded.includes('@')) {
    pseudonym = pseudonymizeEmail(decoded)
  } else if (/[\\/]/.test(decoded)) {
    pseudonym = pseudonymizePath(decoded)
  } else {
    pseudonym = pseudonymizeName(decoded)
  }
  if (decoded === value) return pseudonym
  const encoded = encodeURIComponent(pseudonym)
  return value.includes('/') ? encoded.replace(/%2F/gi, '/') : encoded
}

const IPV4_TEXT_REGEXP = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g
// Also matches texts which are not IPv6 addresses (e.g. `10:00:11`).
const IPV6_TEXT_REGEXP = /(?<![\w:.])(?:[\dA-Fa-f]{0,4}:){2,7}(?:(?:\d{1,3}\.){3}\d{1,3}|[\dA-Fa-f]{0,4})(?![\w:])/
const IP_TEXT_REGEXP = new RegExp(
  `${IPV6_TEXT_REGEXP.source}|${IPV4_TEXT_REGEXP.source}`,
  'g'
)

const pseudonymizeTextIP = match => {
  if (!isIP(match)) return match.replace(IPV4_TEXT_REGEXP, pseudonymizeIP)
  // Node does not bracket IPv6 addresses before ports in its messages
  const withPort = match.match(/^(.+)(:\d+)$/)
  if (
    withPort &&
    (KEPT_IPS.has(withPort[1]) || knownIPv6.has(withPort[1].toLowerCase()))
  ) {
    return pseudonymizeIP(withPort[1]) + withPort[2]
  }
  return pseudonymizeIP(match)
}

const TEXT_RULES = [
  [/\b(Bearer)\s+[\w.~+/=-]+/gi, (match, scheme) => `${scheme} ${REDACTED}`],
  // Only values looking like credentials, not words (e.g. `token is wrong`)
  [
    /\b(Basic|Token)\s+(?:[\w.~+/=-]{16,}|[\w.~+/=-]*[\d=][\w.~+/=-]*)/gi,
    (match, scheme) => `${scheme} ${REDACTED}`
  ],
  // JSON Web Tokens
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, () => REDACTED],
  [
    /([?&#](?:access_token|refresh_token|id_token|token|code|state|client_secret|registration_access_token)=)[^&#\s"'<>]*/gi,
    (match, prefix) => `${prefix}${REDACTED}`
  ],
  // Command line options
  [
    /(--?[\w-]*(?:password|secret|token|login-by-realm)[\w-]*[= ])\S+/gi,
    (match, prefix) => `${prefix}${REDACTED}`
  ],
  // URLs credentials and hosts. IP hosts, bracketed for IPv6, are left to the
  // IP addresses rule so they are replaced once, like the same IPs out of
  // URLs.
  [
    /\b((?:https?|wss?|ftp):\/\/)([^\s/?#@"'<>\\]*@)?(\[[^\]\s]*\]|[^\s/?#:"'<>\\]+)/gi,
    (match, scheme, credentials, host) =>
      `${scheme}${credentials ? `${REDACTED}@` : ''}${
        host.startsWith('[') || isIPv4(host) ? host : pseudonymizeHost(host)
      }`
  ],
  // URLs query parameters
  [
    /([?&](?:Path|path|Name|name|resource|email|q|search)=)([^&#\s"'<>]*)/g,
    (match, prefix, value) => `${prefix}${pseudonymizeQueryValue(value)}`
  ],
  [
    /[\w.%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
    match => pseudonymizeEmail(match)
  ],
  // User names in home directories, which can hold spaces (e.g.
  // `C:\Users\Jean Dupont\AppData`): a known name is preferred to the first
  // word.
  [
    /(\/home\/|\/Users\/|\b[A-Za-z]:[\\/]Users[\\/])([^\\/'"`:)\r\n]+)/g,
    (match, prefix, rest) => {
      // eslint-disable-next-line no-use-before-define
      const user = findKnownName(rest, 0) || rest.split(/\s/)[0]
      if (!user) return match
      return `${prefix}${pseudonymizeName(user)}${rest.slice(user.length)}`
    }
  ],
  [IP_TEXT_REGEXP, pseudonymizeTextIP]
]

const buildKnownNamesIndex = () => {
  knownNamesIndex = new Map()
  for (const name of knownNames) {
    const prefix = name.slice(0, MIN_TEXT_NAME_LENGTH)
    const names = knownNamesIndex.get(prefix) || []
    names.push(name)
    knownNamesIndex.set(prefix, names)
  }
  for (const names of knownNamesIndex.values()) {
    names.sort((a, b) => b.length - a.length)
  }
}

const isWordChar = char => char != null && WORD_CHAR_REGEXP.test(char)
const isPathSeparator = char => char === '/' || char === '\\'

// Technical words are only replaced as path segments (e.g. `Clients` in
// `Clients/invoice.pdf` but not in `OAuth clients`).
const isReplaceableAt = (text, index, name) =>
  !technicalWords.has(name.toLowerCase()) ||
  isPathSeparator(text[index - 1]) ||
  isPathSeparator(text[index + name.length])

// Returns the longest name seen in structured fields found as a whole word at
// the given index.
const findKnownName = (text, index, isAccepted = () => true) => {
  if (!knownNamesIndex || isWordChar(text[index - 1])) return undefined
  const names = knownNamesIndex.get(
    text.slice(index, index + MIN_TEXT_NAME_LENGTH)
  )
  return (
    names &&
    names.find(
      candidate =>
        text.startsWith(candidate, index) &&
        !isWordChar(text[index + candidate.length]) &&
        isAccepted(candidate)
    )
  )
}

// Returns the end of the first known extension of a path segment (e.g.
// `.mp4` in `video.mp4 -> copy.mp4`), including extensions with a dash (e.g.
// `.cozy-note`) but not a conflict suffix (e.g. `.pdf-conflict-...`).
const findKnownExtensionEnd = segment => {
  for (const match of segment.matchAll(
    /\.[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu
  )) {
    const parts = match[0].split('-')
    for (let count = parts.length; count > 0; count--) {
      const extension = parts.slice(0, count).join('-')
      const end = match.index + extension.length
      if (
        KNOWN_EXTENSIONS.has(extension.toLowerCase()) &&
        !isWordChar(segment[end])
      ) {
        return end
      }
    }
  }
  return -1
}

// User names following these folders are already replaced by the home
// directories rule.
const HOME_PARENT_FOLDERS = new Set(wordList('home users'))
const PATH_END_REGEXP = /["'`\r\n]| -> /
// Brackets can be part of names (e.g. `Photos (1)`) and are kept in
// pseudonyms anyway.
const SEGMENT_END_REGEXP = /: |:\d|, |; /

// Returns the path segments following a known name and a separator, which
// can be unknown (e.g. the source of a copy, only found in a message). A
// segment ends at a separator, a quote, an arrow or the end of the line and
// the last one after its known extension or else before punctuation. Paths
// to application code (e.g. stack traces in `app.asar`) are left as is.
const findPathRest = (text, start) => {
  let end = start
  while (isPathSeparator(text[end]) && /[^\s\\/]/.test(text[end + 1] || '')) {
    const segmentStart = end + 1
    const segment = text.slice(segmentStart)
    const separatorIndex = segment.search(/[\\/]/)
    const lineEndIndex = segment.search(PATH_END_REGEXP)
    const boundary = Math.min(
      ...[separatorIndex, lineEndIndex, segment.length].filter(i => i !== -1)
    )
    const extensionEnd = findKnownExtensionEnd(segment.slice(0, boundary))
    const punctuationIndex = segment
      .slice(0, boundary)
      .search(SEGMENT_END_REGEXP)
    if (extensionEnd !== -1 && extensionEnd < boundary) {
      end = segmentStart + extensionEnd
      break
    } else if (extensionEnd === -1 && punctuationIndex !== -1) {
      end = segmentStart + punctuationIndex
      break
    }
    end = segmentStart + boundary
    if (boundary !== separatorIndex) break
  }
  const rest = text.slice(start, end)
  const isCode = rest
    .split(/[\\/]/)
    .some(segment => CODE_FOLDERS.has(segment.toLowerCase()))
  return isCode ? '' : rest
}

// Replaces the names seen in structured fields when they appear as whole
// words, the longest ones first, and the path segments following them.
const replaceKnownNames = text => {
  if (!knownNamesIndex) return text

  let result = ''
  let copied = 0
  let index = 0
  while (index <= text.length - MIN_TEXT_NAME_LENGTH) {
    const name = findKnownName(text, index, candidate =>
      isReplaceableAt(text, index, candidate)
    )
    if (name) {
      const rest = HOME_PARENT_FOLDERS.has(name.toLowerCase())
        ? ''
        : findPathRest(text, index + name.length)
      result +=
        text.slice(copied, index) +
        pseudonymizeName(name) +
        pseudonymizePath(rest)
      index += name.length + rest.length
      copied = index
    } else {
      index += 1
    }
  }
  return result + text.slice(copied)
}

const anonymizeText = text => {
  let result = text
  for (const [regexp, replace] of TEXT_RULES) {
    result = result.replace(regexp, replace)
  }
  return replaceKnownNames(result)
}

/* Structured data */

const isOpaqueId = id => OPAQUE_ID_REGEXPS.some(regexp => regexp.test(id))

const hasStringValue = (object, key) =>
  object != null && typeof object[key] === 'string'

// Errors have a message or a stack, JSON:API errors a detail. Their messages,
// details and reasons can hold personal data: they are never kept as is.
const isError = object =>
  ['message', 'stack', 'detail'].some(key => hasStringValue(object, key))

// Error names are identifiers made of technical words (e.g. `FetchError`,
// `DirectoryNotFound` or PouchDB's `not_found`), as opposed to file names.
const isErrorName = (object, name) =>
  isError(object) &&
  /^[A-Za-z]\w*$/.test(name) &&
  (/(?:Error|Exception)$/.test(name) ||
    name
      .split(/_+|(?<=\p{Ll})(?=\p{Lu})/u)
      .every(word => technicalWords.has(word.toLowerCase())))

// Strings which are JSON documents (e.g. the serialized config or a JSON:API
// error message) are anonymized as such.
const anonymizeJSONOrText = text => {
  if (/^\s*[[{]/.test(text)) {
    try {
      const data = JSON.parse(text)
      if (data && typeof data === 'object') {
        return JSON.stringify(anonymizeValue(data)) // eslint-disable-line no-use-before-define
      }
    } catch (err) {
      // Not JSON
    }
  }
  return anonymizeText(text)
}

const anonymizeString = (value, key, parent) => {
  if (key == null) return anonymizeJSONOrText(value)

  if (SECRET_KEYS.has(key.toLowerCase())) {
    return key.toLowerCase() === 'code' && ERROR_CODE_REGEXP.test(value)
      ? keepTechnical(value)
      : REDACTED
  }
  if (SAFE_KEYS.has(key)) return keepTechnical(value)
  if (PATH_KEYS.has(key)) return pseudonymizePath(value)
  if (ID_KEYS.has(key)) {
    return isOpaqueId(value) ? value : pseudonymizePath(value)
  }
  if (FILE_NAME_KEYS.has(key)) {
    if (key === 'name' && isErrorName(parent, value)) {
      return keepTechnical(value)
    }
    // Titles of JSON:API errors are status messages (e.g. `Precondition
    // Failed`) but could hold names.
    if (key === 'title' && isError(parent)) return anonymizeText(value)
    return /[\\/]/.test(value)
      ? pseudonymizePath(value)
      : pseudonymizeName(value)
  }
  if (WORD_KEYS.has(key)) return pseudonymizeWord(value)
  if (HOST_KEYS.has(key)) {
    return value.includes('://')
      ? anonymizeText(value)
      : pseudonymizeHost(value)
  }
  if (HASH_KEYS.has(key)) {
    return EMPTY_FILE_CHECKSUMS.has(value)
      ? EMPTY_FILE_CHECKSUM
      : pseudonymizeWord(value)
  }
  return anonymizeJSONOrText(value)
}

const isCharacterKey = key => /^\d+$/.test(key)

const anonymizeObject = object => {
  const keys = Object.keys(object)
  // When a string is given as log metadata, winston copies each of its
  // characters under its index (e.g. the realtime token).
  const characterKeys = keys.filter(isCharacterKey)
  const isSplatString =
    characterKeys.length > 0 &&
    characterKeys.every(
      key => typeof object[key] === 'string' && object[key].length <= 2
    )

  const result = {}
  for (const key of keys) {
    rememberTechnicalWords(key)
    if (isSplatString && isCharacterKey(key)) {
      result.splat = REDACTED
    } else if (REDACTED_KEYS.has(key)) {
      result[key] = REDACTED
    } else {
      result[key] = anonymizeValue(object[key], key, object) // eslint-disable-line no-use-before-define
    }
  }
  return result
}

const anonymizeValue = (value, key, parent) => {
  if (typeof value === 'string') return anonymizeString(value, key, parent)
  if (Array.isArray(value)) {
    // Diffs list the property names leading to each change under `path`.
    if (key === 'path') return value
    return value.map(item => anonymizeValue(item, key, parent))
  }
  if (value != null && typeof value === 'object') return anonymizeObject(value)
  return value
}

const anonymizeLine = line => {
  try {
    const record = JSON.parse(line)
    if (record != null && typeof record === 'object') {
      return JSON.stringify(anonymizeValue(record))
    }
  } catch (err) {
    // Not a JSON record
  }
  return anonymizeText(line)
}

// A JSON array (e.g. `pouchdtree.json`) is a list of paths.
const anonymizeDocument = data =>
  JSON.stringify(anonymizeValue(data, Array.isArray(data) ? 'paths' : null))

/* Files */

const isGzipped = file => {
  const fd = fs.openSync(file, 'r')
  try {
    const header = Buffer.alloc(2)
    const bytesRead = fs.readSync(fd, header, 0, 2, 0)
    return bytesRead === 2 && header[0] === 0x1f && header[1] === 0x8b
  } finally {
    fs.closeSync(fd)
  }
}

const readDocument = file => {
  const content = fs.readFileSync(file)
  const text = (isGzipped(file) ? zlib.gunzipSync(content) : content).toString()
  try {
    return JSON.parse(text)
  } catch (err) {
    return undefined
  }
}

const isDocument = file =>
  /\.json(?:\.gz)?$/.test(file) && readDocument(file) !== undefined

async function* readLines(file) {
  const input = fs.createReadStream(file)
  const source = isGzipped(file) ? input.pipe(zlib.createGunzip()) : input
  input.on('error', err => source.destroy(err))
  const lines = readline.createInterface({ input: source, crlfDelay: Infinity })
  for await (const line of lines) {
    yield line
  }
}

const collectNames = async file => {
  if (isDocument(file)) {
    anonymizeDocument(readDocument(file))
  } else {
    for await (const line of readLines(file)) {
      anonymizeLine(line)
    }
  }
}

const writeAnonymized = async (file, output) => {
  const gzipped = isGzipped(file)
  if (isDocument(file)) {
    const content = anonymizeDocument(readDocument(file))
    fs.writeFileSync(output, gzipped ? zlib.gzipSync(content) : content)
    return
  }

  async function* anonymizedLines() {
    for await (const line of readLines(file)) {
      yield `${anonymizeLine(line)}\n`
    }
  }
  const steps = [fs.createWriteStream(output)]
  if (gzipped) steps.unshift(zlib.createGzip())
  await pipeline(anonymizedLines, ...steps)
}

// Compares files, not paths, since different paths can lead to the same file
// (case insensitive file systems, symbolic links...).
const isSameFile = (file, other) => {
  if (!fs.existsSync(other)) return false
  const stats = fs.statSync(file, { bigint: true })
  const otherStats = fs.statSync(other, { bigint: true })
  return stats.dev === otherStats.dev && stats.ino === otherStats.ino
}

const main = async () => {
  const argv = yargs
    .usage('$0 [--output-dir <dir>] [--seed <seed>] <file>...')
    .option('output-dir', {
      alias: 'o',
      describe: 'Directory where pseudonymized files are written',
      type: 'string',
      default: 'pseudonymized'
    })
    .option('seed', {
      alias: 's',
      describe:
        'Secret seed of the pseudonyms, to reuse the ones of a previous run (random by default)',
      type: 'string',
      requiresArg: true
    })
    .demandCommand(1, 'Give at least one log file to pseudonymize')
    .help().argv

  pseudonymSeed = argv.seed || crypto.randomBytes(16).toString('hex')
  // Yarn runs scripts from the repository root, relative paths are given from
  // the directory where it was called.
  const cwd = process.env.INIT_CWD || process.cwd()
  const files = argv._.map(file => path.resolve(cwd, String(file)))
  const outputDir = path.resolve(cwd, argv.outputDir)
  const outputs = files.map(file => path.join(outputDir, path.basename(file)))
  outputs.forEach((output, index) => {
    const input = files.find(file => isSameFile(file, output))
    if (input) throw new Error(`${input} would be overwritten`)
    if (outputs.indexOf(output) !== index) {
      throw new Error(`Several files are named ${path.basename(output)}`)
    }
  })

  // A first pass collects the names found in structured fields so they can be
  // replaced in free text during the second one, whatever their order.
  rememberSourceWords()
  for (const file of files) {
    await collectNames(file)
  }
  buildKnownNamesIndex()

  fs.mkdirSync(outputDir, { recursive: true })
  for (const [index, file] of files.entries()) {
    await writeAnonymized(file, outputs[index])
    console.error(`${file} -> ${outputs[index]}`) // eslint-disable-line no-console
  }
  /* eslint-disable no-console */
  console.error('Review the pseudonymized files before sharing them.')
  console.error(
    `Seed: ${pseudonymSeed} (give it with --seed to get the same pseudonyms in other logs, never share it)`
  )
  /* eslint-enable no-console */
}

main().catch(err => {
  console.error(err.message) // eslint-disable-line no-console
  process.exitCode = 1
})
