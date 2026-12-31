// Copyright (c) 2025 Verdaccio contributors
// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

'use strict';

const buildDebug = require('debug');
const { readFile, stat, writeFile } = require('node:fs');
const { dirname, resolve } = require('node:path');
const { constants, pluginUtils } = require('@verdaccio/core');
const { unlockFile } = require('@verdaccio/file-locking');
const {
  DEFAULT_BCRYPT_ROUNDS, addUserToHTPasswd, changePasswordToHTPasswd,
  lockAndRead, parseHTPasswd, sanityCheck, stringToUtf8, verifyPassword,
} = require('./utils');
const debug = buildDebug('verdaccio:plugin:htpasswd');
const DEFAULT_SLOW_VERIFY_MS = 200;

class HTPasswd extends pluginUtils.Plugin {
  users;
  maxUsers;
  hashConfig;
  path;
  slowVerifyMs;
  logger;
  lastTime;

  constructor(config, options) {
    super(config, options);
    this.users = {};
    this.logger = options.logger;
    this.maxUsers = Number.isInteger(config.max_users) && config.max_users > 0 ? config.max_users : -1;
    const { bcrypt, md5, sha1 } = constants.HtpasswdHashAlgorithm;
    const algorithm = config.algorithm === undefined ? bcrypt : config.algorithm;
    if (![bcrypt, md5, sha1].includes(algorithm)) {
      throw new Error('Unsupported htpasswd hash algorithm');
    }
    let rounds;
    debug(`password hash algorithm: ${algorithm}`);
    if (algorithm === constants.HtpasswdHashAlgorithm.bcrypt) {
      rounds = config.rounds || DEFAULT_BCRYPT_ROUNDS;
    } else if (config.rounds !== undefined) {
      this.logger.warn({ algo: algorithm }, 'Option "rounds" is not valid for "@{algo}" algorithm');
    }
    this.hashConfig = {
      algorithm,
      rounds,
    };
    this.lastTime = null;
    const { file } = config;
    debug('file: %s', file);
    if (!file) {
      throw new Error('should specify "file" in config');
    }
    debug('config path: %s', options?.config?.configPath);
    this.path = resolve(dirname(options?.config?.configPath), file);
    this.logger.info({ file: this.path }, 'using htpasswd file: @{file}');
    debug('htpasswd path:', this.path);
    if (config.slow_verify_ms) {
      this.logger.info({ ms: config.slow_verify_ms }, 'slow_verify_ms enabled for @{ms}');
    }
    this.slowVerifyMs = config.slow_verify_ms || DEFAULT_SLOW_VERIFY_MS;
  }

  authenticate(user, password, cb) {
    debug('authenticate %s', user);
    this.reload(async (err) => {
      debug('reloaded');
      if (err) {
        debug('error %o', err);
        return cb(err.code === 'ENOENT' ? null : err);
      }
      if (!this.users[user]) {
        debug('user %s not found', user);
        return cb(null, false);
      }
      let passwordValid = false;
      try {
        const start = new Date();
        passwordValid = await verifyPassword(password, this.users[user]);
        const durationMs = new Date().getTime() - start.getTime();
        if (durationMs > this.slowVerifyMs) {
          debug('password for user "%s" took %sms to verify', user, durationMs);
          this.logger.warn({ user, durationMs }, 'Password for user "@{user}" took @{durationMs}ms to verify');
        }
      } catch (error) {
        this.logger.error({ message: error.message }, 'Unable to verify user password: @{message}');
      }
      if (!passwordValid) {
        debug('password invalid for %s', user);
        return cb(null, false);
      }
      return cb(null, [user]);
    });
  }

  async adduser(user, password, realCb) {
    const pathPass = this.path;
    debug('adduser %s', user);
    let sanity = await sanityCheck(user, password, verifyPassword, this.users, this.maxUsers);
    debug('sanity check: %s', sanity);
    if (sanity) {
      debug('sanity check failed');
      return realCb(sanity, false);
    }
    lockAndRead(pathPass, async (err, res) => {
      let locked = false;
      debug('locked and read');
      const cb = (err) => {
        if (locked) {
          unlockFile(pathPass, () => {
            realCb(err, !err);
          });
        } else {
          realCb(err, !err);
        }
      };
      if (!err) {
        debug('locked');
        locked = true;
      }
      if (err && err.code !== 'ENOENT') {
        return cb(err);
      }
      debug('read file');
      const body = (res || '').toString('utf8');
      this.users = parseHTPasswd(body);
      debug('parsed users');
      sanity = await sanityCheck(user, password, verifyPassword, this.users, this.maxUsers);
      debug('sanity check: %s', sanity);
      if (sanity) {
        debug('sanity check failed');
        return cb(sanity);
      }
      try {
        debug('add user to htpasswd file');
        this._writeFile(await addUserToHTPasswd(body, user, password, this.hashConfig), cb);
        debug('user added');
      } catch (err) {
        debug('error %o', err);
        return cb(err);
      }
    });
  }

  reload(callback) {
    debug('reload users');
    debug('path: %s', this.path);
    stat(this.path, (err, stats) => {
      if (err) {
        return callback(err);
      }
      if (this.lastTime === stats.mtime) {
        return callback();
      }
      this.lastTime = stats.mtime;
      readFile(this.path, 'utf8', (err, buffer) => {
        if (err) {
          return callback(err);
        }
        debug('reload users total: %s', Object.keys(this.users).length);
        Object.assign(this.users, parseHTPasswd(buffer));
        callback();
      });
    });
  }

  _writeFile(body, cb) {
    writeFile(this.path, body, (err) => {
      if (err) {
        cb(err);
      } else {
        this.reload(() => {
          cb(null);
        });
      }
    });
  }

  changePassword(user, password, newPassword, realCb) {
    debug('change password %s', user);
    lockAndRead(this.path, async (err, res) => {
      debug('locked and read');
      let locked = false;
      const pathPassFile = this.path;
      const cb = (err) => {
        if (locked) {
          unlockFile(pathPassFile, () => {
            realCb(err, !err);
          });
        } else {
          realCb(err, !err);
        }
      };
      if (!err) {
        locked = true;
      }
      if (err && err.code !== 'ENOENT') {
        return cb(err);
      }
      const body = stringToUtf8(res);
      this.users = parseHTPasswd(body);
      try {
        debug('change password for user %s', user);
        this._writeFile(await changePasswordToHTPasswd(body, user, password, newPassword, this.hashConfig), cb);
      } catch (err) {
        debug('error changing password %o', err);
        return cb(err);
      }
    });
  }
}

module.exports = { HTPasswd };
