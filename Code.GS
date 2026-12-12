/**
 * LEARNING PORTFOLIO — Google Apps Script Web App
 * ------------------------------------------------
 * Setup:
 *  1. Create a Google Sheet. Extensions > Apps Script.
 *  2. Paste this file into Code.gs, and add an HTML file named "Index" with Index.html.
 *  3. In CONFIG below, set SETUP_CODE to a secret word of your choice (and adjust the rest).
 *  4. In the editor, select the function "setup" and click Run once, and approve the permissions
 *     (Sheets + Drive). This creates the header row and the uploads folder.
 *  5. Deploy > New deployment > Web app
 *       Execute as: Me
 *       Who has access: Anyone
 *  6. Open the web app URL. Because no teacher exists yet, it shows "Set up the first teacher account":
 *     enter the SETUP_CODE, your username, name and passcode.
 *  7. In the app, open "Users" to add students and other teachers (one by one, or paste a whole class list).
 *     After changing code: Deploy > Manage deployments > Edit (pencil) > Version: New version > Deploy.
 *
 * ACCOUNTS & ROLES
 *  Sign-in is username + passcode. Every account has a role:
 *    student -> writes and edits their own portfolio
 *    teacher -> sees every student's portfolio, the class overview, and manages accounts
 *  Accounts are stored in the script's properties (passcodes are salted + hashed, never stored as text).
 *  Students do not appear in the sheet until they save their first entry.
 *
 * VERSION LOG
 *  All portfolio data goes to the active sheet (in a web app: the first/leftmost tab).
 *  Every save appends a NEW row (Version 1, 2, 3 …) — nothing is overwritten.
 *    Status = current   -> the latest version of an entry
 *    Status = previous  -> an older version, kept for history
 *    Status = deleted   -> the entry was deleted (history kept)
 *  Tip: filter the Status column by "current" to see just the latest entries.
 *  "Starred" = TRUE marks a student's "best work" (shown first in their portfolio).
 *
 * IMAGE UPLOADS
 *  Saved to Drive: <Uploads folder>/<username>/<timestamp>_<file name>
 *  The uploads folder is created next to this spreadsheet (or set UPLOAD_ROOT_FOLDER_ID).
 */

const CONFIG = {
  APP_TITLE: 'My Learning Portfolio',

  // Secret word needed ONCE, to create the first teacher account on the sign-in page.
  // Leave blank to keep setup locked. Not used after the first teacher exists.
  SETUP_CODE: '9999',

  // true  = students may create their own (student) accounts on the sign-in page.
  // false = only teachers create accounts, on the Users page. (Recommended.)
  ALLOW_STUDENT_SIGNUP: false,
  // If self sign-up is on and this is set, students must enter this code to sign up.
  CLASS_CODE: '',

  MIN_PASSCODE_LENGTH: 4,

  // Optional: ID of an existing Drive folder for uploads (the part after /folders/ in its URL).
  UPLOAD_ROOT_FOLDER_ID: '',
  MAX_UPLOAD_MB: 8,

  SESSION_HOURS: 6,          // how long a sign-in lasts without activity (max 6)
  MAX_CONTENT_CHARS: 45000   // a Sheets cell holds 50,000 characters
};

const ROLES = ['student', 'teacher'];

const HEADERS = ['Entry ID', 'Version', 'Status', 'Saved At', 'Created', 'Student', 'Student Name',
  'Title', 'Tags', 'Content (HTML)', 'Images', 'Change Note', 'Starred'];
const COL = { ID: 0, VERSION: 1, STATUS: 2, SAVED: 3, CREATED: 4, STUDENT: 5, NAME: 6,
  TITLE: 7, TAGS: 8, CONTENT: 9, IMAGES: 10, NOTE: 11, STAR: 12 };
const STATUS = { CURRENT: 'current', PREVIOUS: 'previous', DELETED: 'deleted' };

/* =========================== Web app entry =========================== */

function doGet() {
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle(CONFIG.APP_TITLE)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/** Run once from the editor to authorise Sheets + Drive and prepare the sheet and folder. */
function setup() {
  getSheet_();
  const root = getRootFolder_();
  Logger.log('Sheet ready. Uploads folder: ' + root.getUrl());
  Logger.log(hasTeacher_() ? 'Teacher account exists.' :
    (CONFIG.SETUP_CODE ? 'Open the web app to create the first teacher account.' : 'Set CONFIG.SETUP_CODE, then open the web app.'));
}

/* =========================== Public API: sign-in =========================== */

function getBootstrap(token) {
  const out = {
    title: CONFIG.APP_TITLE,
    needsSetup: !hasTeacher_(),
    setupLocked: !CONFIG.SETUP_CODE,
    allowSignup: !!CONFIG.ALLOW_STUDENT_SIGNUP,
    needsClassCode: !!CONFIG.ALLOW_STUDENT_SIGNUP && !!CONFIG.CLASS_CODE,
    minPasscode: CONFIG.MIN_PASSCODE_LENGTH,
    user: null
  };
  try { out.user = resolveUser_(token); } catch (e) { /* not signed in */ }
  return out;
}

/** Creates the very first teacher account. Needs CONFIG.SETUP_CODE. */
function setupFirstTeacher(setupCode, username, name, passcode) {
  if (!CONFIG.SETUP_CODE) throw new Error('Setup is locked. Set SETUP_CODE in Code.gs first.');
  if (String(setupCode || '').trim() !== CONFIG.SETUP_CODE) throw new Error('Setup code is incorrect.');
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    if (hasTeacher_()) throw new Error('A teacher account already exists. Please sign in.');
    createAccount_(username, name, 'teacher', passcode);
  } finally {
    lock.releaseLock();
  }
  return login(username, passcode);
}

/** Student self sign-up (only if ALLOW_STUDENT_SIGNUP is true). */
function register(username, name, passcode, classCode) {
  if (!CONFIG.ALLOW_STUDENT_SIGNUP) throw new Error('Accounts are created by your teacher.');
  if (CONFIG.CLASS_CODE && String(classCode || '').trim() !== CONFIG.CLASS_CODE) throw new Error('Class code is incorrect.');
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    createAccount_(username, name, 'student', passcode);
  } finally {
    lock.releaseLock();
  }
  return login(username, passcode);
}

function login(username, passcode) {
  username = normUser_(username);
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get('fail:' + username) || 0);
  if (fails >= 5) throw new Error('Too many attempts. Try again in 15 minutes, or ask your teacher to reset your passcode.');

  const acct = getAccount_(username);
  if (!acct || acct.hash !== hash_(String(passcode || ''), acct.salt)) {
    cache.put('fail:' + username, String(fails + 1), 900);
    throw new Error('Username or passcode is incorrect.');
  }
  if (acct.disabled) throw new Error('This account is turned off. Please ask your teacher.');
  cache.remove('fail:' + username);

  acct.lastLogin = new Date().toISOString();
  putAccount_(username, acct);
  const token = Utilities.getUuid();
  cache.put('sess:' + token, username + '|' + (acct.sv || 0), sessionSeconds_());
  return { token: token, user: userFrom_(username, acct) };
}

function logout(token) {
  if (token) CacheService.getScriptCache().remove('sess:' + token);
  return true;
}

function setDisplayName(token, name) {
  const user = resolveUser_(token);
  name = cleanName_(name);
  const acct = getAccount_(user.id);
  acct.name = name;
  putAccount_(user.id, acct);
  return userFrom_(user.id, acct);
}

/** Signed-in user changes their own passcode. Signs out their other devices. */
function changePasscode(token, current, next) {
  const user = resolveUser_(token);
  const acct = getAccount_(user.id);
  if (acct.hash !== hash_(String(current || ''), acct.salt)) throw new Error('Current passcode is incorrect.');
  setPasscode_(acct, next);
  putAccount_(user.id, acct);
  CacheService.getScriptCache().put('sess:' + token, user.id + '|' + acct.sv, sessionSeconds_()); // keep this device signed in
  return true;
}

/* =========================== Public API: user management (teachers) =========================== */

function listUsers(token) {
  requireTeacher_(token);
  return allAccounts_().map(publicUser_).sort(function (a, b) {
    return a.role === b.role ? a.name.localeCompare(b.name) : (a.role === 'teacher' ? -1 : 1);
  });
}

/** u = { username, name, role, passcode } */
function addUser(token, u) {
  requireTeacher_(token);
  u = u || {};
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const username = createAccount_(u.username, u.name, u.role, u.passcode);
    return publicUser_({ username: username, acct: getAccount_(username) });
  } finally {
    lock.releaseLock();
  }
}

/** u = { username, name, role, disabled, passcode (optional: sets a new passcode) } */
function updateUser(token, u) {
  const me = requireTeacher_(token);
  u = u || {};
  const username = normUser_(u.username);
  const role = normRole_(u.role);
  const disabled = !!u.disabled;
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const acct = getAccount_(username);
    if (!acct) throw new Error('Account not found.');
    if (username === me.id && (role !== 'teacher' || disabled)) {
      throw new Error("You can't remove your own teacher role or turn off your own account.");
    }
    const losingTeacher = roleOf_(acct) === 'teacher' && !acct.disabled && (role !== 'teacher' || disabled);
    if (losingTeacher && activeTeacherCount_() <= 1) throw new Error('There must be at least one active teacher.');

    acct.name = cleanName_(u.name);
    acct.role = role;
    acct.disabled = disabled;
    if (u.passcode) setPasscode_(acct, u.passcode); // also signs the user out everywhere
    if (disabled) acct.sv = (acct.sv || 0) + 1;
    putAccount_(username, acct);
    return publicUser_({ username: username, acct: acct });
  } finally {
    lock.releaseLock();
  }
}

/** Removes the account. The student's portfolio entries stay in the sheet. */
function deleteUser(token, username) {
  const me = requireTeacher_(token);
  username = normUser_(username);
  if (username === me.id) throw new Error("You can't delete your own account.");
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const acct = getAccount_(username);
    if (!acct) return true;
    if (roleOf_(acct) === 'teacher' && !acct.disabled && activeTeacherCount_() <= 1) {
      throw new Error('There must be at least one active teacher.');
    }
    PropertiesService.getScriptProperties().deleteProperty('acct:' + username);
    return true;
  } finally {
    lock.releaseLock();
  }
}

/**
 * Adds many accounts at once. One per line:  username, full name, role, passcode
 * role defaults to student; a 6-digit passcode is generated if left out.
 * Returns one result per line (including generated passcodes, so the teacher can hand them out).
 */
function bulkAddUsers(token, text) {
  requireTeacher_(token);
  const lines = String(text || '').split(/\r?\n/).map(function (l) { return l.trim(); })
    .filter(function (l) { return l && !/^username\b/i.test(l); });
  if (!lines.length) throw new Error('Paste at least one line.');
  if (lines.length > 200) throw new Error('Please add at most 200 accounts at a time.');

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    return lines.map(function (line) {
      const p = line.split(/\t|,/).map(function (x) { return x.trim(); });
      const out = { username: (p[0] || '').toLowerCase(), name: p[1] || '', role: (p[2] || 'student').toLowerCase(), passcode: p[3] || randomPasscode_() };
      try {
        createAccount_(out.username, out.name, out.role, out.passcode);
        out.ok = true;
      } catch (e) {
        out.ok = false;
        out.error = e.message;
        out.passcode = '';
      }
      return out;
    });
  } finally {
    lock.releaseLock();
  }
}

/* =========================== Public API: entries =========================== */

/** Latest version of every entry the user may see. */
function listEntries(token) {
  const user = resolveUser_(token);
  const entries = readRows_(getSheet_())
    .map(function (x) { return toObj_(x.r); })
    .filter(function (e) { return e.id && e.status === STATUS.CURRENT && canView_(user, e.student); })
    .sort(function (a, b) { return b.updatedAt.localeCompare(a.updatedAt); });
  return { user: user, entries: entries, roster: user.isTeacher ? studentRoster_() : [] };
}

/** Marks / unmarks an entry as "best work". Does not create a new version. */
function toggleStar(token, id, starred) {
  const user = resolveUser_(token);
  const sheet = getSheet_();
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const cur = findCurrent_(readRows_(sheet), id);
    if (!cur) throw new Error('Entry not found.');
    if (String(cur.r[COL.STUDENT]) !== user.id) throw new Error('You can only star your own entries.');
    sheet.getRange(cur.row, COL.STAR + 1).setValue(!!starred);
    cur.r[COL.STAR] = !!starred;
    return toObj_(cur.r);
  } finally {
    lock.releaseLock();
  }
}

/** Every saved version of one entry, newest first. */
function getHistory(token, id) {
  const user = resolveUser_(token);
  const versions = readRows_(getSheet_())
    .map(function (x) { return toObj_(x.r); })
    .filter(function (e) { return e.id === String(id); });
  if (!versions.length) throw new Error('Entry not found.');
  if (!canView_(user, versions[0].student)) throw new Error('You cannot view this entry.');
  return versions.sort(function (a, b) { return b.version - a.version; });
}

/**
 * Creates an entry (no id) or saves a new version of an existing one.
 * data = { id, version, title, tags, contentHtml, note }
 */
function saveEntry(token, data) {
  const user = resolveUser_(token);
  data = data || {};
  const clean = cleanInput_(data);
  const sheet = getSheet_();

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const now = new Date();
    if (data.id) {
      const cur = findCurrent_(readRows_(sheet), data.id);
      if (!cur) throw new Error('Entry not found. It may have been deleted.');
      if (String(cur.r[COL.STUDENT]) !== user.id) throw new Error('You can only edit your own entries.');
      const curVersion = Number(cur.r[COL.VERSION]) || 1;
      if (data.version && Number(data.version) !== curVersion) {
        throw new Error('This entry was changed in another window (now version ' + curVersion + '). Reload the page before saving.');
      }
      const before = toObj_(cur.r);
      if (before.title === clean.title && before.tags.join(', ') === clean.tags.join(', ') &&
          before.contentHtml === clean.html && !clean.note) {
        before.unchanged = true;
        return before;
      }
      return appendVersion_(sheet, cur, user, clean, now);
    }

    const row = [Utilities.getUuid(), 1, STATUS.CURRENT, now, now, user.id, user.name,
      clean.title, clean.tags.join(', '), clean.html, extractImages_(clean.html).join('\n'), clean.note || 'First version', false];
    sheet.appendRow(safeRow_(row));
    return toObj_(row);
  } finally {
    lock.releaseLock();
  }
}

/** Makes an older version the newest version again (the history in between is kept). */
function restoreVersion(token, id, version) {
  const user = resolveUser_(token);
  const sheet = getSheet_();
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const rows = readRows_(sheet);
    const cur = findCurrent_(rows, id);
    if (!cur) throw new Error('Entry not found.');
    if (String(cur.r[COL.STUDENT]) !== user.id) throw new Error('You can only restore your own entries.');
    const src = rows.find(function (x) {
      return String(x.r[COL.ID]) === String(id) && Number(x.r[COL.VERSION]) === Number(version);
    });
    if (!src) throw new Error('Version ' + version + ' not found.');
    const clean = {
      title: String(src.r[COL.TITLE]),
      tags: cleanTags_(src.r[COL.TAGS]),
      html: String(src.r[COL.CONTENT]),
      note: 'Restored from version ' + version
    };
    return appendVersion_(sheet, cur, user, clean, new Date());
  } finally {
    lock.releaseLock();
  }
}

/** Marks the entry as deleted. All its versions stay in the sheet. */
function deleteEntry(token, id) {
  const user = resolveUser_(token);
  const sheet = getSheet_();
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const cur = findCurrent_(readRows_(sheet), id);
    if (!cur) return true;
    if (String(cur.r[COL.STUDENT]) !== user.id) throw new Error('You can only delete your own entries.');
    sheet.getRange(cur.row, COL.STATUS + 1).setValue(STATUS.DELETED);
    return true;
  } finally {
    lock.releaseLock();
  }
}

/* =========================== Public API: images =========================== */

/**
 * Saves an uploaded image to Drive in the student's own subfolder.
 * file = { name, mimeType, base64 }
 */
function uploadImage(token, file) {
  const user = resolveUser_(token);
  file = file || {};
  const mime = String(file.mimeType || '').toLowerCase();
  const allowed = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
  if (allowed.indexOf(mime) === -1) throw new Error('Only JPG, PNG, GIF or WebP images can be uploaded.');

  const bytes = Utilities.base64Decode(String(file.base64 || ''));
  if (!bytes.length) throw new Error('The image was empty.');
  if (bytes.length > CONFIG.MAX_UPLOAD_MB * 1024 * 1024) throw new Error('Image is larger than ' + CONFIG.MAX_UPLOAD_MB + ' MB.');

  const folder = getUserFolder_(user);
  const stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd-HHmmss');
  const safeName = String(file.name || 'image').replace(/[^\w.\- ]+/g, '_').slice(0, 80);
  const driveFile = folder.createFile(Utilities.newBlob(bytes, mime, stamp + '_' + safeName));
  const sharing = shareFile_(driveFile);

  return {
    id: driveFile.getId(),
    url: 'https://lh3.googleusercontent.com/d/' + driveFile.getId(),
    driveUrl: driveFile.getUrl(),
    name: driveFile.getName(),
    sharing: sharing
  };
}

/* =========================== Entry helpers =========================== */

function cleanInput_(data) {
  const html = sanitizeHtml_(data.contentHtml);
  if (html.length > CONFIG.MAX_CONTENT_CHARS) {
    throw new Error('This entry is too long to store (' + html.length + ' characters, max ' + CONFIG.MAX_CONTENT_CHARS + '). Split it into two entries.');
  }
  return {
    title: String(data.title || '').trim().slice(0, 200) || 'Untitled entry',
    tags: cleanTags_(data.tags),
    html: html,
    note: String(data.note || '').trim().slice(0, 300)
  };
}

function appendVersion_(sheet, cur, user, clean, now) {
  const version = (Number(cur.r[COL.VERSION]) || 1) + 1;
  sheet.getRange(cur.row, COL.STATUS + 1).setValue(STATUS.PREVIOUS);
  const row = [cur.r[COL.ID], version, STATUS.CURRENT, now, cur.r[COL.CREATED], user.id, user.name,
    clean.title, clean.tags.join(', '), clean.html, extractImages_(clean.html).join('\n'), clean.note, isStarred_(cur.r[COL.STAR])];
  sheet.appendRow(safeRow_(row));
  return toObj_(row);
}

function findCurrent_(rows, id) {
  return rows.find(function (x) {
    return String(x.r[COL.ID]) === String(id) && String(x.r[COL.STATUS]) === STATUS.CURRENT;
  });
}

function canView_(user, student) {
  return user.isTeacher || student === user.id;
}

function toObj_(r) {
  return {
    id: String(r[COL.ID] || ''),
    version: Number(r[COL.VERSION]) || 1,
    status: String(r[COL.STATUS] || STATUS.CURRENT),
    updatedAt: iso_(r[COL.SAVED]),
    createdAt: iso_(r[COL.CREATED]),
    student: String(r[COL.STUDENT] || ''),
    studentName: String(r[COL.NAME] || ''),
    title: String(r[COL.TITLE] || ''),
    tags: cleanTags_(r[COL.TAGS]),
    contentHtml: String(r[COL.CONTENT] || ''),
    note: String(r[COL.NOTE] || ''),
    starred: isStarred_(r[COL.STAR])
  };
}

function isStarred_(v) {
  return v === true || String(v).toUpperCase() === 'TRUE';
}

/** Student accounts, for the teacher's class overview (so students with no entries still appear). */
function studentRoster_() {
  return allAccounts_()
    .filter(function (a) { return roleOf_(a.acct) === 'student'; })
    .map(function (a) { return { id: a.username, name: a.acct.name || a.username, disabled: !!a.acct.disabled }; });
}

/* =========================== Account helpers =========================== */

function resolveUser_(token) {
  const cache = CacheService.getScriptCache();
  const raw = token ? cache.get('sess:' + token) : null;
  if (!raw) throw new Error('SESSION_EXPIRED');
  const parts = raw.split('|');
  const username = parts[0];
  const acct = getAccount_(username);
  // Account deleted, turned off, or passcode reset since this sign-in -> sign out.
  if (!acct || acct.disabled || Number(parts[1] || 0) !== (acct.sv || 0)) {
    cache.remove('sess:' + token);
    throw new Error('SESSION_EXPIRED');
  }
  cache.put('sess:' + token, raw, sessionSeconds_()); // sliding expiry
  return userFrom_(username, acct);
}

function requireTeacher_(token) {
  const user = resolveUser_(token);
  if (!user.isTeacher) throw new Error('Only teachers can do this.');
  return user;
}

function userFrom_(username, acct) {
  const role = roleOf_(acct);
  return { id: username, name: acct.name || username, role: role, isTeacher: role === 'teacher' };
}

function publicUser_(a) {
  return {
    username: a.username,
    name: a.acct.name || a.username,
    role: roleOf_(a.acct),
    disabled: !!a.acct.disabled,
    created: a.acct.created || '',
    lastLogin: a.acct.lastLogin || ''
  };
}

function roleOf_(acct) {
  return acct && acct.role === 'teacher' ? 'teacher' : 'student'; // older accounts without a role are students
}

function normUser_(username) {
  return String(username || '').trim().toLowerCase();
}

function normRole_(role) {
  role = String(role || 'student').trim().toLowerCase();
  if (ROLES.indexOf(role) === -1) throw new Error('Role must be "student" or "teacher".');
  return role;
}

function cleanName_(name) {
  name = String(name || '').trim().slice(0, 80);
  if (!name) throw new Error('Please enter a name.');
  return name;
}

/** Validates and stores a new account. Caller holds the script lock. Returns the username. */
function createAccount_(username, name, role, passcode) {
  username = normUser_(username);
  if (!/^[a-z0-9._@-]{3,60}$/.test(username)) {
    throw new Error('Username "' + username + '" is not valid: use 3–60 letters, numbers, dot, dash, underscore or @.');
  }
  if (getAccount_(username)) throw new Error('Username "' + username + '" is already taken.');
  const acct = { name: cleanName_(name), role: normRole_(role), created: new Date().toISOString(), lastLogin: '', disabled: false, sv: 0 };
  setPasscode_(acct, passcode);
  acct.sv = 0;
  putAccount_(username, acct);
  return username;
}

/** Sets a new passcode and signs the account out of every device. */
function setPasscode_(acct, passcode) {
  passcode = String(passcode || '');
  if (passcode.length < CONFIG.MIN_PASSCODE_LENGTH) {
    throw new Error('Passcode must be at least ' + CONFIG.MIN_PASSCODE_LENGTH + ' characters.');
  }
  if (passcode.length > 64) throw new Error('Passcode is too long.');
  acct.salt = Utilities.getUuid();
  acct.hash = hash_(passcode, acct.salt);
  acct.sv = (acct.sv || 0) + 1;
}

function getAccount_(username) {
  const raw = PropertiesService.getScriptProperties().getProperty('acct:' + username);
  return raw ? JSON.parse(raw) : null;
}

function putAccount_(username, acct) {
  PropertiesService.getScriptProperties().setProperty('acct:' + username, JSON.stringify(acct));
}

function allAccounts_() {
  const props = PropertiesService.getScriptProperties().getProperties();
  return Object.keys(props)
    .filter(function (k) { return k.indexOf('acct:') === 0; })
    .map(function (k) { return { username: k.slice(5), acct: JSON.parse(props[k]) }; });
}

function hasTeacher_() {
  return allAccounts_().some(function (a) { return roleOf_(a.acct) === 'teacher'; });
}

function activeTeacherCount_() {
  return allAccounts_().filter(function (a) { return roleOf_(a.acct) === 'teacher' && !a.acct.disabled; }).length;
}

function randomPasscode_() {
  let s = '';
  for (let i = 0; i < 6; i++) s += Math.floor(Math.random() * 10);
  return s;
}

function hash_(passcode, salt) {
  let bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + ':' + passcode, Utilities.Charset.UTF_8);
  for (let i = 0; i < 100; i++) bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes);
  return Utilities.base64Encode(bytes);
}

function sessionSeconds_() {
  return Math.min(21600, Math.max(600, CONFIG.SESSION_HOURS * 3600));
}

/* =========================== Sheet helpers =========================== */

/** Returns the active sheet, creating the header row or upgrading an older layout if needed. */
function getSheet_() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
  if (sheet.getLastRow() === 0) {
    writeHeader_(sheet);
    return sheet;
  }
  const hdr = sheet.getRange(1, 1, 1, HEADERS.length).getValues()[0];
  if (hdr[0] === 'Entry ID' && hdr[1] === 'Created') {
    migrateFromV1_(sheet);
  } else if (hdr[0] === 'Entry ID') {
    // Add any newer columns (e.g. "Starred") to sheets created by an earlier version.
    HEADERS.forEach(function (h, i) {
      if (!hdr[i]) sheet.getRange(1, i + 1).setValue(h).setFontWeight('bold').setBackground('#e8eefc');
    });
  }
  return sheet;
}

function writeHeader_(sheet) {
  sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold').setBackground('#e8eefc');
  sheet.setFrozenRows(1);
  sheet.getRange('D:E').setNumberFormat('yyyy-mm-dd hh:mm:ss');
  sheet.setColumnWidth(COL.CONTENT + 1, 400);
  // Grey out older versions and deleted entries so the current ones stand out.
  const rule = SpreadsheetApp.newConditionalFormatRule()
    .whenFormulaSatisfied('=$C2<>"current"')
    .setFontColor('#9aa0a6')
    .setRanges([sheet.getRange(2, 1, sheet.getMaxRows() - 1, HEADERS.length)])
    .build();
  sheet.setConditionalFormatRules(sheet.getConditionalFormatRules().concat([rule]));
}

/** Converts the earlier one-row-per-entry layout into the version-log layout. */
function migrateFromV1_(sheet) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    if (sheet.getRange(1, 2).getValue() !== 'Created') return; // already migrated
    const last = sheet.getLastRow();
    const old = last > 1 ? sheet.getRange(2, 1, last - 1, 10).getValues() : [];
    // old: ID, Created, Last Updated, Student, Student Name, Title, Tags, Content, Version, Images
    const rows = old.filter(function (r) { return r[0]; }).map(function (r) {
      return [r[0], Number(r[8]) || 1, STATUS.CURRENT, r[2] || r[1], r[1], r[3], r[4], r[5], r[6], r[7],
        r[9] || extractImages_(String(r[7])).join('\n'), 'Imported from earlier version of the app', false];
    });
    sheet.clear();
    sheet.clearConditionalFormatRules();
    writeHeader_(sheet);
    if (rows.length) sheet.getRange(2, 1, rows.length, HEADERS.length).setValues(rows.map(safeRow_));
  } finally {
    lock.releaseLock();
  }
}

function readRows_(sheet) {
  const last = sheet.getLastRow();
  if (last < 2) return [];
  return sheet.getRange(2, 1, last - 1, HEADERS.length).getValues()
    .map(function (r, i) { return { row: i + 2, r: r }; });
}

/** Stop user text that starts with = + - @ from being read as a spreadsheet formula. */
function safeRow_(row) {
  return row.map(function (v) {
    return (typeof v === 'string' && /^[=+\-@]/.test(v)) ? "'" + v : v;
  });
}

function iso_(v) {
  if (!v) return '';
  const d = v instanceof Date ? v : new Date(v);
  return isNaN(d.getTime()) ? String(v) : d.toISOString();
}

function cleanTags_(tags) {
  const arr = Array.isArray(tags) ? tags : String(tags || '').split(',');
  const seen = {};
  return arr.map(function (t) { return String(t).trim().slice(0, 40); })
    .filter(function (t) {
      const k = t.toLowerCase();
      if (!t || seen[k]) return false;
      seen[k] = true;
      return true;
    })
    .slice(0, 15);
}

/* =========================== Drive helpers =========================== */

function getRootFolder_() {
  if (CONFIG.UPLOAD_ROOT_FOLDER_ID) return DriveApp.getFolderById(CONFIG.UPLOAD_ROOT_FOLDER_ID);
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('uploadRoot');
  if (id) {
    try {
      const f = DriveApp.getFolderById(id);
      if (!f.isTrashed()) return f;
    } catch (e) { /* folder deleted: create a new one */ }
  }
  const parents = DriveApp.getFileById(SpreadsheetApp.getActiveSpreadsheet().getId()).getParents();
  const parent = parents.hasNext() ? parents.next() : DriveApp.getRootFolder();
  const root = parent.createFolder(CONFIG.APP_TITLE + ' – Uploads');
  props.setProperty('uploadRoot', root.getId());
  return root;
}

/** One subfolder per student, named by their email / username. */
function getUserFolder_(user) {
  const props = PropertiesService.getScriptProperties();
  const key = 'folder:' + user.id;
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const id = props.getProperty(key);
    if (id) {
      try {
        const f = DriveApp.getFolderById(id);
        if (!f.isTrashed()) return f;
      } catch (e) { /* recreate below */ }
    }
    const root = getRootFolder_();
    const existing = root.getFoldersByName(user.id);
    const folder = existing.hasNext() ? existing.next() : root.createFolder(user.id);
    folder.setDescription('Portfolio uploads for ' + user.name + ' (' + user.id + ')');
    props.setProperty(key, folder.getId());
    return folder;
  } finally {
    lock.releaseLock();
  }
}

/** Images must be viewable by link to show inside entries. Falls back to domain-only if public links are blocked. */
function shareFile_(file) {
  try {
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    return 'anyone-with-link';
  } catch (e) {
    try {
      file.setSharing(DriveApp.Access.DOMAIN_WITH_LINK, DriveApp.Permission.VIEW);
      return 'domain-with-link';
    } catch (e2) {
      return 'private';
    }
  }
}

/** Lists the images in an entry, as Drive links where possible. */
function extractImages_(html) {
  const out = [];
  const re = /<img[^>]+src\s*=\s*["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(String(html || '')))) {
    const drive = m[1].match(/lh3\.googleusercontent\.com\/d\/([\w-]+)/);
    const url = drive ? 'https://drive.google.com/file/d/' + drive[1] + '/view' : m[1];
    if (out.indexOf(url) === -1) out.push(url);
  }
  return out;
}

/* =========================== HTML helpers =========================== */

const ALLOWED_TAGS = ['p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'a', 'h1', 'h2', 'h3', 'h4',
  'ol', 'ul', 'li', 'blockquote', 'pre', 'code', 'span', 'img', 'sub', 'sup', 'div'];
const ALLOWED_ATTRS = ['class', 'style', 'href', 'target', 'rel', 'src', 'alt', 'width', 'height',
  'data-list', 'data-language', 'spellcheck', 'contenteditable'];

/** Allow-list sanitiser: keeps only the formatting the editor produces. */
function sanitizeHtml_(html) {
  const s = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\s*(script|style|iframe|object|embed|svg|math|template|textarea|select|title|noscript)\b[\s\S]*?<\s*\/\s*\1\s*>/gi, '');
  return s.split(/(<[^>]*>)/).map(function (part) {
    if (part.charAt(0) !== '<') return part.replace(/</g, '&lt;');
    const m = part.match(/^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9]*)\b([\s\S]*?)(\/?)\s*>$/);
    if (!m) return '';
    const name = m[2].toLowerCase();
    if (ALLOWED_TAGS.indexOf(name) === -1) return '';
    if (m[1]) return '</' + name + '>';
    return '<' + name + cleanAttrs_(m[3]) + '>';
  }).join('');
}

function cleanAttrs_(attrs) {
  let out = '';
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(attrs))) {
    const name = m[1].toLowerCase();
    if (ALLOWED_ATTRS.indexOf(name) === -1) continue;
    const val = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : (m[4] || '');
    if ((name === 'href' || name === 'src') && !safeUrl_(val, name)) continue;
    if (name === 'style' && /expression|url\s*\(|javascript:|@import|behavior/i.test(val)) continue;
    out += ' ' + name + '="' + val.replace(/"/g, '&quot;').replace(/</g, '&lt;') + '"';
  }
  return out;
}

function safeUrl_(value, attr) {
  const v = String(value).replace(/&#?\w+;?/g, '').replace(/[\s\u0000-\u001f]/g, '').toLowerCase();
  if (/^(https?:|mailto:|tel:|#|\/)/.test(v)) return true;
  if (/^[a-z][a-z0-9+.\-]*:/.test(v)) return false; // javascript:, data:, vbscript: …
  return attr === 'href';
}
