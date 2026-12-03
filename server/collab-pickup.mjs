import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runAntigravity } from './antigravity-acp.mjs';
import { runCodex } from './codex-runner.mjs';
import { callCollab, collabProject } from './collab-tools.mjs';
import { entries, readTask, saveRevision } from './collab-store.mjs';
import { withManualReceipt } from './collab-workflow.mjs';
import { changedFiles, committedHead } from './worktree-manager.mjs';

function available(task, actor) {
  return task?.status === 'implementing' && task.implementer === actor && task.pickup?.actor === actor &&
    task.pickup.role === 'implementer' && !task.pickup.acknowledged_at && !task.waiting &&
    !['running', 'stop_requested'].includes(task.automatic_run?.state);
}

async function runAssignment(directory, task, root, actor, outerSignal) {
  const started_at = new Date().toISOString();
  const run = { id: randomUUID(), state: 'running', pid: process.pid, started_at, actor };
  const claimed = { ...task, revision: task.revision + 1, pickup: { ...task.pickup, acknowledged_at: started_at }, automatic_run: run,
    event: { actor, action: 'automatic_pickup', at: started_at, note: 'Automatic worker accepted the assigned implementation.', run_id: run.id } };
  outerSignal.throwIfAborted();
  if (!await saveRevision(directory, claimed)) return null;

  const controller = new AbortController();
  const stop = () => controller.abort();
  outerSignal.addEventListener('abort', stop, { once: true });
  if (outerSignal.aborted) stop();
  const { signal } = controller;
  const monitor = (async () => {
    try {
      while (!signal.aborted) {
        const latest = await readTask(directory);
        if (latest?.automatic_run?.id !== run.id || latest.automatic_run.state !== 'running' || latest.implementer !== actor) {
          controller.abort();
          return;
        }
        await delay(150, undefined, { signal });
      }
    } catch { controller.abort(); }
  })();

  const outcome = { ...run };
  let permission;
  try {
    if ((await withManualReceipt(task, directory)).pickup?.acknowledged_at) {
      const error = new Error('A manual checkout claimed this assignment during pickup. Continue in the client.');
      error.code = 'MANUAL_PICKUP';
      throw error;
    }
    const checkout = await callCollab('collab_task_checkout', { workspace_path: root, task_id: task.task_id }, actor, signal, run.id);
    const cwd = checkout.worktree_path;
    outcome.worktree_path = cwd;
    const brief = `Task ${task.task_id}\n${task.brief}\n\nAcceptance criteria\n${task.acceptance}`;
    const result = actor === 'codex'
      ? await runCodex({ cwd, hasGit: true, sandbox: 'workspace-write', ...task.worker_settings, signal,
        prompt: `Implement the task in this worktree. Leave commits, merges and deployment to the caller. Report the edits and observed tests.\n\n${brief}` })
      : await runAntigravity({ cwd, kind: 'delegate', task: brief, signal, onSession(id) { outcome.provider_session_id = id; }, onProgress() {},
        onPermission(request) { permission ??= request.title; return 'reject'; } });
    outcome.provider_session_id = result.session_id ?? result.antigravity_session_id;
    if (result.model_settings) outcome.model_settings = result.model_settings;
    outcome.reply = result.reply.slice(0, 4000);
    outcome.state = 'completed';
  } catch (error) {
    outcome.state = signal.aborted ? 'stopped' : error.code === 'MANUAL_PICKUP' ? 'manual_pickup' : 'failed';
    outcome.reason = signal.aborted ? 'Automatic pickup stopped. Inspect the preserved worktree.' : String(error.message).slice(0, 1000);
  } finally {
    if (permission !== undefined && !signal.aborted) {
      outcome.state = 'needs_input';
      outcome.reason = `Antigravity requested user authorization: ${permission}. Inspect the worktree and use an interactive client to continue.`;
    }
    controller.abort();
    outerSignal.removeEventListener('abort', stop);
    await monitor;
  }
  if (outcome.worktree_path) {
    try {
      const files = await changedFiles(outcome.worktree_path);
      outcome.changes = files.slice(0, 50);
      outcome.changed_file_count = files.length;
      outcome.head = await committedHead(outcome.worktree_path);
    } catch (error) { outcome.inspection_error = error.message.slice(0, 500); }
  }
  // Keep the ownership fence until the provider has exited and its worktree has
  // been inspected. Concurrent lead handoffs/progress use the same revision CAS.
  for (;;) {
    const latest = await readTask(directory);
    if (latest?.automatic_run?.id !== run.id) throw new Error('Pickup ownership changed unexpectedly. Inspect the task before retrying.');
    const at = new Date().toISOString();
    if (latest.automatic_run.state === 'stop_requested') {
      outcome.state = 'stopped';
      outcome.reason = 'Stop request received. Inspect the preserved worktree.';
    }
    const note = outcome.reason ?? 'Automatic worker finished. Inspect the changes, run the checks and submit the intended commit.';
    const next = { ...latest, revision: latest.revision + 1, automatic_run: { ...outcome, finished_at: at },
      waiting: outcome.state === 'manual_pickup' ? null : { actor, waiting_for: outcome.state === 'completed' ? 'client' : 'human', reason: note, since: at },
      event: { actor, action: 'automatic_pickup_finished', at, note, run_id: run.id, outcome: outcome.state } };
    if (await saveRevision(directory, next)) return { task_id: task.task_id, ...next.automatic_run };
  }
}

export async function scanPickups(workspacePath, actor, signal, onResult) {
  if (!['codex', 'antigravity'].includes(actor)) throw new Error('Background pickup requires the Codex or Antigravity CLI backend.');
  const repository = await collabProject(workspacePath, signal);
  let processed = 0;
  for (const entry of await entries(repository.tasks)) {
    signal.throwIfAborted();
    if (!entry.isDirectory() || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(entry.name)) continue;
    const directory = join(repository.tasks, entry.name);
    const task = await withManualReceipt(await readTask(directory), directory);
    if (!available(task, actor)) continue;
    const result = await runAssignment(directory, task, repository.root, actor, signal);
    if (result) {
      processed++;
      onResult(result);
    }
  }
  return processed;
}
