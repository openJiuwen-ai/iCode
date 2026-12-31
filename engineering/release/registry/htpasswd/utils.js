// Copyright (c) 2025 Verdaccio contributors
// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

'use strict';

const md5 = require('apache-md5');
const bcrypt = require('bcryptjs');
const buildDebug = require('debug');
const createError = require('http-errors');
const crypto = require('node:crypto');
const { API_ERROR, HTTP_STATUS, constants } = require('@verdaccio/core');
const { readFile } = require('@verdaccio/file-locking');
const debug = buildDebug('verdaccio:plugin:htpasswd:utils');
const DEFAULT_BCRYPT_ROUNDS = 10;

function lockAndRead(name, cb) {
  readFile(name, { lock: true }, (err, res) => {
    if (err) {
      return cb(err);
    }
    return cb(null, res);
  });
}

function parseHTPasswd(input) {
  return input.split(/[\r]?[\n]/).reduce((result, line) => {
    const args = line.split(':', 3).map((str) => str.trim());
    if (args.length > 1) {
      result[args[0]] = args[1];
    }
    return result;
  }, {});
}

async function verifyPassword(passwd, hash) {
  if (hash.match(/^\$2([aby])\$/)) {
    return await bcrypt.compare(passwd, hash);
  } else if (hash.indexOf('{PLAIN}') === 0) {
    return passwd === hash.slice(7);
  } else if (hash.indexOf('{SHA}') === 0) {
    return (crypto
      .createHash('sha1')
      .update(passwd, 'utf8')
      .digest('base64') === hash.slice(5));
  }
  return (hash.startsWith('$apr1$') || hash.startsWith('$1$')) && md5(passwd, hash) === hash;
}

async function generateHtpasswdLine(user, passwd, hashConfig) {
  let hash;
  debug('algorithm %o', hashConfig.algorithm);
  switch (hashConfig.algorithm) {
    case constants.HtpasswdHashAlgorithm.bcrypt:
      hash = await bcrypt.hash(passwd, hashConfig.rounds || DEFAULT_BCRYPT_ROUNDS);
      break;
    case constants.HtpasswdHashAlgorithm.md5:
      hash = md5(passwd);
      break;
    case constants.HtpasswdHashAlgorithm.sha1:
      hash = '{SHA}' + crypto.createHash('sha1').update(passwd, 'utf8').digest('base64');
      break;
    default:
      throw createError('Unexpected hash algorithm');
  }
  const comment = 'autocreated ' + new Date().toJSON();
  return `${user}:${hash}:${comment}\n`;
}

async function addUserToHTPasswd(body, user, passwd, hashConfig) {
  if (user !== encodeURIComponent(user)) {
    const err = createError('username should not contain non-uri-safe characters');
    err.status = HTTP_STATUS.CONFLICT;
    throw err;
  }
  let newline = await generateHtpasswdLine(user, passwd, hashConfig);
  if (body.length && body[body.length - 1] !== '\n') {
    newline = '\n' + newline;
  }
  return body + newline;
}

async function sanityCheck(user, password, verifyFn, users, maxUsers) {
  let err;
  if (!user || !password) {
    debug('username or password is missing');
    err = Error(API_ERROR.USERNAME_PASSWORD_REQUIRED);
    err.status = HTTP_STATUS.BAD_REQUEST;
    return err;
  }
  const hash = users[user];
  if (maxUsers < 0) {
    debug('registration is disabled');
    err = Error(API_ERROR.REGISTRATION_DISABLED);
    err.status = HTTP_STATUS.CONFLICT;
    return err;
  }
  if (hash) {
    const auth = await verifyFn(password, users[user]);
    if (auth) {
      debug(`user ${user} already exists`);
      err = Error(API_ERROR.USERNAME_ALREADY_REGISTERED);
      err.status = HTTP_STATUS.CONFLICT;
      return err;
    }
    debug(`user ${user} exists but password is wrong`);
    err = Error(API_ERROR.UNAUTHORIZED_ACCESS);
    err.status = HTTP_STATUS.UNAUTHORIZED;
    return err;
  } else if (Object.keys(users).length >= maxUsers) {
    debug('maximum amount of users reached');
    err = Error(API_ERROR.MAX_USERS_REACHED);
    err.status = HTTP_STATUS.FORBIDDEN;
    return err;
  }
  debug('sanity check passed');
  return null;
}

async function changePasswordToHTPasswd(body, user, passwd, newPasswd, hashConfig) {
  debug('change password for user %o', user);
  const lines = body.split('\n');
  const userLineIndex = lines.findIndex((line) => line.split(':', 1).shift() === user);
  if (userLineIndex === -1) {
    debug('user %o does not exist', user);
    throw new Error(`Unable to change password for user '${user}': user does not currently exist`);
  }
  const [username, hash] = lines[userLineIndex].split(':', 2);
  const passwordValid = await verifyPassword(passwd, hash);
  if (!passwordValid) {
    debug(`invalid old password`);
    throw new Error(`Unable to change password for user '${user}': invalid old password`);
  }
  const updatedUserLine = await generateHtpasswdLine(username, newPasswd, hashConfig);
  lines.splice(userLineIndex, 1, updatedUserLine);
  debug('password changed');
  return lines.join('\n');
}

function stringToUtf8(authentication) {
  return (authentication || '').toString();
}

module.exports = {
  DEFAULT_BCRYPT_ROUNDS, addUserToHTPasswd, changePasswordToHTPasswd, generateHtpasswdLine,
  lockAndRead, parseHTPasswd, sanityCheck, stringToUtf8, verifyPassword,
};
