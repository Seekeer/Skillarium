// How an agent may start a skill, read from the frontmatter of its SKILL.md:
// "manual" — only the user's /name (disable-model-invocation: true),
// "model" — only the agent itself (user-invocable: false),
// "auto" — both; null when SKILL.md cannot be read.
const fs = require('node:fs');
const path = require('node:path');

const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

// Top-level "key: value" lines of the leading --- block, keys and values in lower case.
function frontmatter(text) {
  const match = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  const fields = {};
  if (!match) return fields;
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^([A-Za-z0-9_-]+):[ \t]*(.*?)[ \t]*$/.exec(line);
    if (field) fields[field[1].toLowerCase()] = field[2].replace(/^(['"])(.*)\1$/, '$2').toLowerCase();
  }
  return fields;
}

function invocationOf(text) {
  const fields = frontmatter(text);
  if (fields['disable-model-invocation'] === 'true') return 'manual';
  if (fields['user-invocable'] === 'false') return 'model';
  return 'auto';
}

function readInvocation(folder) {
  try { return invocationOf(fs.readFileSync(path.join(folder, 'SKILL.md'), 'utf8')); } catch { return null; }
}

// Adds "invocation" to every skill of a `projects status` result, read from its library's folder.
function withInvocation(status) {
  if (!status || !Array.isArray(status.skills)) return status;
  const folders = new Map((status.libraries || []).map((library) => [library.name, library.path]));
  return {
    ...status,
    skills: status.skills.map((skill) => {
      const library = folders.get(skill.library);
      const known = typeof library === 'string' && path.isAbsolute(library) && SKILL_NAME.test(skill.name || '');
      return { ...skill, invocation: known ? readInvocation(path.join(library, 'skills', skill.name)) : null };
    }),
  };
}

module.exports = { frontmatter, invocationOf, readInvocation, withInvocation };
