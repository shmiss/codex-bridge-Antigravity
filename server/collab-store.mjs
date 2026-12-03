import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, link, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const revisionPattern = /^\d{8}\.json$/;
const eventPageSize = 50;

export async function entries(directory) {
  return readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
}

async function versions(directory) {
  return (await entries(directory))
    .filter(entry => entry.isFile() && revisionPattern.test(entry.name))
    .map(entry => entry.name).sort();
}

async function readRevision(directory, file) {
  return JSON.parse(await readFile(join(directory, file), 'utf8'));
}

function asEvent({ revision, event }) {
  return { revision, ...event };
}

export async function readTask(directory, history = false) {
  const files = await versions(directory);
  if (!files.length) return null;
  const current = await readRevision(directory, files.at(-1));
  if (!history) return current;
  const previous = await Promise.all(files.slice(-eventPageSize, -1).map(file => readRevision(directory, file)));
  return { ...current, events: [...previous, current].map(asEvent) };
}

export async function readTaskUpdates(directory, afterRevision) {
  const files = await versions(directory);
  if (!files.length) return null;
  const latest = files.at(-1);
  const task = await readRevision(directory, latest);
  if (afterRevision > task.revision) throw new Error('after_revision is ahead of this task. Read the current task before continuing.');
  const page = files.filter(file => Number.parseInt(file, 10) > afterRevision).slice(0, eventPageSize);
  const events = await Promise.all(page.map(async file => asEvent(file === latest ? task : await readRevision(directory, file))));
  const cursor = events.at(-1)?.revision ?? afterRevision;
  return { task, events, cursor, has_more: cursor < task.revision };
}

// A report pins each task revision before reading history. Concurrent newly
// appended revisions belong to the next report.
export async function readTaskEvents(directory, through, signal) {
  const files = (await versions(directory)).filter(file => Number.parseInt(file, 10) <= through);
  if (files.length !== through) throw new Error('Task history is incomplete through the requested revision.');
  const events = [];
  for (let i = 0; i < files.length; i += eventPageSize) {
    signal?.throwIfAborted();
    const page = await Promise.all(files.slice(i, i + eventPageSize).map(file => readRevision(directory, file)));
    events.push(...page.map(asEvent));
  }
  return events;
}

export async function saveRevision(directory, value) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  const final = join(directory, `${String(value.revision).padStart(8, '0')}.json`);
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  try {
    await link(temporary, final);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  } finally {
    await unlink(temporary);
  }
}
