'use strict';

// Where iCloud sync (src/core/icloud-sync.mjs, src/main/icloud-sync-service.cjs) keeps Scrolls and Grids: the private CloudKit
// database of the Apple ID signed in under File > Sync with iCloud, in the container NoteMind's "Notepads on the web" uses. Until
// 2.4 this file published the iCloud Drive copies one way ("Scrolls on the Web", 2.3.0); sync replaces that, keeping the record
// types and the list 2.3.0 readers know (see src/core/icloud-sync.mjs), and retires the records 2.3.0 published from this computer.

const crypto = require('node:crypto');

/** Where the records live: the container and web token NoteMind uses (AcctMind's, made in CloudKit Console 2026-11-09,
 * DEVELOPMENT environment, sign-in callback "postMessage", allowed origins seancheren.com and test.seancheren.com). The token is
 * not a secret: every page that uses CloudKit JS ships it, and it only lets a page ask a person to sign in. The sign-in itself
 * happens in the browser at seancheren.com/account/apple/ (src/main/apple-signin.cjs); the page that uses the token is ScrollMind's
 * own (src/main/icloud-web-page.js), given the seancheren.com origin the token allows. */
const CLOUD = Object.freeze({
  container: 'iCloud.com.seancheren.acctmind',
  environment: 'development',
  apiToken: '61dc739a9fdb70f28ea080bc17c5ef420164be6e50ccd77ed4e791d714bd364f',
  page: 'https://seancheren.com/ScrollMind/icloud/',
  site: 'https://seancheren.com', // where Sign in with Apple ID happens, in the browser (src/main/apple-signin.cjs; MINDSUITE_SITE may name the test instance)
});
const FILE_TYPE = 'ScrollMindFile';
const INDEX_TYPE = 'ScrollMindIndex';
const INDEX_NAME = 'scrollmind-index';
const FORMAT = 1;
const ASSET_BYTES = 12 * 1024 * 1024;

/** The record 2.3.0 published for the iCloud Drive copy at this path ('Scrolls/<name>.sm'). */
const recordName = (rel) => `smf-${crypto.createHash('sha256').update(rel).digest('hex').slice(0, 40)}`;

module.exports = { CLOUD, FILE_TYPE, INDEX_TYPE, INDEX_NAME, FORMAT, ASSET_BYTES, recordName };
