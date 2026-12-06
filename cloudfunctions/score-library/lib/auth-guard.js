'use strict';

const { assertRightsForBackup, rightsForbidden } = require('./library-payload.js');

const EXPECTED_APPID = 'wx9142fc0ff112bdba';
const EXPECTED_ENV = 'dolce-d0g4g643258589ae3';
const OPENID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function assertAppAndEnv(cloud, { allowAnonymous = false, expectedEnv, hasInjectedCloud = false } = {}) {
  let ctx = {};
  try {
    ctx = (cloud && typeof cloud.getWXContext === 'function' ? cloud.getWXContext() : {}) || {};
  } catch (err) {
    if (!allowAnonymous) throw fail('LIBRARY_AUTH_REQUIRED', 'Unable to read caller context.');
    ctx = {};
  }

  if (ctx.APPID != null && ctx.APPID !== EXPECTED_APPID) {
    throw fail('LIBRARY_FORBIDDEN_APP', 'Mini Program AppID mismatch.');
  }
  if (!hasInjectedCloud && !allowAnonymous && ctx.APPID !== EXPECTED_APPID) {
    throw fail('LIBRARY_FORBIDDEN_APP', 'Mini Program AppID is required.');
  }

  const targetEnv = expectedEnv || EXPECTED_ENV;
  if (ctx.ENV != null && ctx.ENV !== targetEnv) {
    throw fail('LIBRARY_FORBIDDEN_ENV', 'CloudBase environment mismatch.');
  }
  if (!hasInjectedCloud && !allowAnonymous && ctx.ENV && ctx.ENV !== targetEnv) {
    throw fail('LIBRARY_FORBIDDEN_ENV', 'CloudBase environment mismatch.');
  }

  const validOpenid = typeof ctx.OPENID === 'string' && OPENID_RE.test(ctx.OPENID);
  if (!allowAnonymous && !validOpenid) {
    throw fail('LIBRARY_AUTH_REQUIRED', 'Sign in to access the cloud score library.');
  }

  return {
    openid: validOpenid ? ctx.OPENID : null,
    appid: ctx.APPID || null,
    env: ctx.ENV || targetEnv,
  };
}

function assertActiveContent(record, label = 'score') {
  if (!record) throw fail('LIBRARY_NOT_FOUND', `The requested ${label} was not found.`);
  if (record.contentStatus && record.contentStatus !== 'active') {
    throw fail('LIBRARY_RIGHTS_REVOKED', `This ${label} is unavailable (${record.contentStatus}).`);
  }
}

function evaluateExit1aShare(rights, { reviewStatus, lowConfidenceCount, hasAmbiguity } = {}) {
  if (!rights || rights.contentStatus !== 'active') {
    throw fail('LIBRARY_RIGHTS_REVOKED', 'Score rights have been revoked or taken down.');
  }
  if (reviewStatus !== 'confirmed' || lowConfidenceCount !== 0 || hasAmbiguity === true) {
    throw rightsForbidden('Only fully confirmed scores with zero ambiguity can be shared.');
  }
  if (rights.licenseSource === 'private_rehearsal') {
    throw rightsForbidden('Private rehearsal scores cannot be shared.');
  }
  if (rights.licenseSource === 'choir_authorized' || rights.visibility === 'choir_only') {
    throw rightsForbidden('Choir-only scores cannot be shared externally.');
  }
  if (rights.visibility === 'share_readonly') {
    throw rightsForbidden('Read-only shared scores cannot be re-forwarded.');
  }
  if (rights.allowForwardAndBackup !== true) {
    throw rightsForbidden('Sharing requires explicit owner forward/backup authorization.');
  }
  return true;
}

function evaluateExit1bDolcechoirExport(rights, { reviewStatus, lowConfidenceCount, hasAmbiguity } = {}) {
  evaluateExit1aShare(rights, { reviewStatus, lowConfidenceCount, hasAmbiguity });
  if (rights.allowVectorPdfExport !== true) {
    throw rightsForbidden('Package export requires vector export authorization.');
  }
  return true;
}

function evaluateExit2Backup(rights) {
  return assertRightsForBackup(rights);
}

function evaluateExit3VectorPdfExport(rights, { openid, isChoirMember = false, shareValid = false, isConfirmed = true } = {}) {
  if (!rights || rights.contentStatus !== 'active') {
    throw fail('LIBRARY_RIGHTS_REVOKED', 'Vector PDF export blocked: content is no longer active.');
  }
  if (!isConfirmed) {
    throw rightsForbidden('Score review must be confirmed before exporting vector PDF.');
  }
  if (rights.licenseSource === 'private_rehearsal') {
    throw rightsForbidden('Private rehearsal scores cannot be exported.');
  }
  if (rights.allowVectorPdfExport !== true) {
    throw rightsForbidden('Vector PDF export is disabled by the score rights.');
  }
  if (rights.licenseSource === 'choir_authorized' || rights.choirId != null) {
    if (!isChoirMember) throw fail('LIBRARY_RIGHTS_REVOKED', 'Active choir membership is required to export this score.');
    return true;
  }
  if (rights.visibility === 'share_readonly') {
    if (!shareValid) throw fail('LIBRARY_RIGHTS_REVOKED', 'Active share authorization is required to export this score.');
    return true;
  }
  if (rights.ownerOpenId != null && rights.ownerOpenId !== openid) {
    throw rightsForbidden('Only the score owner can export this personal backup.');
  }
  return true;
}

module.exports = {
  EXPECTED_APPID,
  EXPECTED_ENV,
  OPENID_RE,
  assertAppAndEnv,
  assertActiveContent,
  evaluateExit1aShare,
  evaluateExit1bDolcechoirExport,
  evaluateExit2Backup,
  evaluateExit3VectorPdfExport,
};
