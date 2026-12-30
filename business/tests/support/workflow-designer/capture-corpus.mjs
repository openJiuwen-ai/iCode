#!/usr/bin/env node
// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = path.join(HERE, "scripts");
const NEGATIVE_DIR = path.join(SCRIPTS_DIR, "negative");
const ORACLE_DIR = path.join(HERE, "oracle");

const TMP_ROOT = path.join(fs.realpathSync("/tmp"), "wd-corpus");
const PROJECT_DIR = path.join(TMP_ROOT, "proj");
const WORKFLOWS_DIR = path.join(PROJECT_DIR, ".chrys", "workflows");
const HOME_DIR = path.join(TMP_ROOT, "home");
const SESSION_ROOT = path.join(TMP_ROOT, "session-root");

const MOCK_MODEL_ID = "c0rpu5000001";
const MOCK_MODEL_NAME = "Corpus Mock";

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

let engine = null;

function log(message) {
  process.stdout.write(`${message}\n`);
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function engineCommand() {
  if (engine !== null) {
    return engine;
  }
  for (const candidate of ["icode", "chrys"]) {
    const probe = spawnSync(candidate, ["--version"], { encoding: "utf8" });
    if (!probe.error && probe.status === 0) {
      engine = { command: candidate, version: probe.stdout.trim() };
      return engine;
    }
  }
  fail("No engine CLI found on PATH (tried `icode` and `chrys`). This tool needs a real engine.");
}

function resetDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

function copyScripts() {
  fs.mkdirSync(WORKFLOWS_DIR, { recursive: true });
  const copy = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith(".py")) {
        fs.copyFileSync(path.join(dir, name), path.join(WORKFLOWS_DIR, name));
      }
    }
  };
  copy(SCRIPTS_DIR);
  copy(NEGATIVE_DIR);
}

function writeMockModelProfile() {
  const modelsDir = path.join(HOME_DIR, ".chrys", "models");
  fs.mkdirSync(modelsDir, { recursive: true });
  fs.writeFileSync(
    path.join(modelsDir, `${MOCK_MODEL_ID}.yaml`),
    `name: ${MOCK_MODEL_NAME}\nprovider: mock\napi_style: chat_completions\nmodel_id: corpus-mock\n`,
  );
}

function runEnv() {
  return {
    ...process.env,
    HOME: HOME_DIR,
    CHRYS_SESSION_ROOT_DIR: SESSION_ROOT,
    CHRYS_MODEL_PROFILE: MOCK_MODEL_ID,
  };
}

function runWorkflow(id) {
  return spawnSync(engineCommand().command, ["workflow", "run", id, "--trust"], {
    cwd: PROJECT_DIR,
    env: runEnv(),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function runDirs() {
  const found = new Set();
  const sessions = path.join(SESSION_ROOT, "sessions");
  if (!fs.existsSync(sessions)) {
    return found;
  }
  for (const session of fs.readdirSync(sessions)) {
    const workflows = path.join(sessions, session, "workflows");
    if (!fs.existsSync(workflows)) {
      continue;
    }
    for (const run of fs.readdirSync(workflows)) {
      const dir = path.join(workflows, run);
      if (fs.existsSync(path.join(dir, "spec.json"))) {
        found.add(dir);
      }
    }
  }
  return found;
}

function newRunDir(before, result, id) {
  const after = runDirs();
  const fresh = [...after].filter((dir) => !before.has(dir));
  if (fresh.length === 0) {
    fail(
      `Workflow ${id} produced no new run directory.\n` +
        `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
  fresh.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return fresh[0];
}

function extractManifest(text) {
  const anchor = text.indexOf('\n "manifest":');
  const keyAt = anchor >= 0 ? anchor + 1 : text.indexOf('"manifest"');
  if (keyAt < 0) {
    return null;
  }
  let cursor = text.indexOf(":", keyAt + '"manifest"'.length);
  if (cursor < 0) {
    return null;
  }
  cursor += 1;
  while (cursor < text.length && /\s/.test(text[cursor])) {
    cursor += 1;
  }
  const start = cursor;
  if (text[start] !== "{" && text[start] !== "[") {
    return null;
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === "{" || char === "[") {
      depth += 1;
    } else if (char === "}" || char === "]") {
      depth -= 1;
      if (depth === 0) {
        return reindent(text.slice(start, index + 1));
      }
    }
  }
  return null;
}

function reindent(raw) {
  return raw
    .split("\n")
    .map((line, index) => {
      if (index === 0) {
        return line;
      }
      const leading = (line.match(/^ */) ?? [""])[0].length;
      return " ".repeat(Math.max(0, 2 * (leading - 1))) + line.trimStart();
    })
    .join("\n");
}

function capturePositive(id) {
  const before = runDirs();
  const result = runWorkflow(id);
  const dir = newRunDir(before, result, id);
  const spec = fs.readFileSync(path.join(dir, "spec.json"), "utf8");
  const manifest = extractManifest(spec);
  if (manifest === null) {
    fail(`Workflow ${id} ran but its spec.json has no extractable manifest object.`);
  }
  fs.writeFileSync(path.join(ORACLE_DIR, `${id}.manifest.json`), `${manifest}\n`);
  log(`  ${id}: manifest captured (run failed at its first node, as designed)`);
}

function cleanErrorLine(text) {
  const lines = text.replace(ANSI, "").split(/\r?\n/);
  const errorLine = lines.find((line) => /^Error:\s*/.test(line));
  if (errorLine) {
    return errorLine.trim();
  }
  const nonEmpty = lines.filter((line) => line.trim() !== "");
  return nonEmpty.length > 0 ? nonEmpty[nonEmpty.length - 1].trim() : "";
}

function captureNegative(id) {
  const result = runWorkflow(id);
  const combined = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  const message = cleanErrorLine(combined);
  if (!message) {
    fail(`Negative case ${id} produced no error line; the script may no longer violate its rule.`);
  }
  log(`  ${id}: ${message}`);
  return message;
}

function main() {
  const { command, version } = engineCommand();
  fs.mkdirSync(ORACLE_DIR, { recursive: true });

  resetDir(TMP_ROOT);
  fs.mkdirSync(HOME_DIR, { recursive: true });
  fs.mkdirSync(SESSION_ROOT, { recursive: true });
  copyScripts();
  writeMockModelProfile();

  log(`Engine: ${command} ${version}`);
  log(`Project: ${PROJECT_DIR}`);

  const positives = fs
    .readdirSync(SCRIPTS_DIR)
    .filter((name) => name.endsWith(".py"))
    .map((name) => path.basename(name, ".py"))
    .sort();
  const negatives = fs
    .readdirSync(NEGATIVE_DIR)
    .filter((name) => name.endsWith(".py"))
    .map((name) => path.basename(name, ".py"))
    .sort();

  log(`Capturing ${positives.length} positive case(s)…`);
  for (const id of positives) {
    capturePositive(id);
  }

  log(`Capturing ${negatives.length} negative case(s)…`);
  const negativeErrors = {};
  for (const id of negatives) {
    negativeErrors[id] = captureNegative(id);
  }
  fs.writeFileSync(path.join(ORACLE_DIR, "negative-errors.json"), `${JSON.stringify(negativeErrors, null, 2)}\n`);

  const versions = {
    engine: version,
    capturedAt: new Date().toISOString(),
    cases: positives,
    negativeCases: negatives,
  };
  fs.writeFileSync(path.join(ORACLE_DIR, "versions.json"), `${JSON.stringify(versions, null, 2)}\n`);

  log(`Wrote oracle for ${positives.length} positive and ${negatives.length} negative case(s) to ${ORACLE_DIR}`);
}

main();
