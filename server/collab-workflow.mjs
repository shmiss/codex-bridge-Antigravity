import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { entries, readTask, readTaskEvents } from './collab-store.mjs';
import { committedHead, git } from './worktree-manager.mjs';

const defaultPickupMs = 15 * 60 * 1000;
const delivered = task => ['merged', 'archived'].includes(task.status);

// A checkout has always returned its caller's revision. A per-assignment
// receipt preserves that contract and fences competing background consumers.
export async function withManualReceipt(task, directory, claim = false) {
  if (!task?.pickup?.assignment_revision || task.pickup.role !== 'implementer' || task.pickup.acknowledged_at) return task;
  const path = join(directory, `manual-pickup-${task.pickup.assignment_revision}`);
  if (claim) await mkdir(path, { mode: 0o700 }).catch(e => { if (e.code !== 'EEXIST') throw e; });
  const marker = await stat(path).catch(e => { if (e.code !== 'ENOENT') throw e; });
  if (!marker) return task;
  return { ...task, pickup: { ...task.pickup, acknowledged_at: marker.mtime.toISOString() } };
}

export function sameRelations(task, args) {
  return (task.parent_task_id ?? null) === (args.parent_task_id ?? null) &&
    JSON.stringify(task.depends_on ?? []) === JSON.stringify([...(args.depends_on ?? [])].sort());
}

export async function taskRelations(repository, args, actor) {
  const parent = args.parent_task_id;
  const dependencies = [...(args.depends_on ?? [])].sort();
  if (new Set(dependencies).size !== dependencies.length || [parent, ...dependencies].includes(args.task_id)) {
    throw new Error('Task dependencies must be distinct and task links cannot refer to the new task itself.');
  }
  if (parent) {
    const task = await readTask(join(repository.tasks, parent));
    if (!task || task.lead !== actor || ['approved', 'merged', 'archived'].includes(task.status)) {
      throw new Error('Only the current lead of an open parent task in this repository can create a child.');
    }
  }
  for (const id of dependencies) {
    const other = await readTask(join(repository.tasks, id));
    if (!other) throw new Error('Dependencies must be existing tasks in this repository.');
  }
  // Links are fixed at creation and point only to already-published records.
  return { ...(parent && { parent_task_id: parent }), ...(dependencies.length && { depends_on: dependencies }) };
}

export async function dependencyBase(repository, task, signal) {
  if (!task.depends_on?.length || task.status !== 'ready') return task.base_commit;
  const head = await committedHead(repository.root, signal);
  const commits = [task.base_commit];
  for (const id of task.depends_on) {
    const prerequisite = await readTask(join(repository.tasks, id));
    if (!prerequisite || !delivered(prerequisite) || !prerequisite.delivery?.approved_commit) {
      throw new Error(`Dependency ${id} has no verified merge yet.`);
    }
    commits.push(prerequisite.delivery.approved_commit);
  }
  for (const commit of new Set(commits)) {
    const result = await git(repository.root, ['--no-replace-objects', 'merge-base', '--is-ancestor', commit, head], signal, [0, 1]);
    if (result.code !== 0) throw new Error('Assign the dependent task from a checkout containing its original base and all merged dependencies.');
  }
  return head;
}

function pickup(role, actor, at, timeout) {
  return { role, actor, assigned_at: at, due_at: new Date(Date.parse(at) + (timeout ?? defaultPickupMs)).toISOString(), acknowledged_at: null };
}

function currentOwner(task) {
  if (task.status === 'implementing') return task.implementer;
  if (task.status === 'in_review') return task.submission?.reviewer;
  return null;
}

function acknowledge(next, actor, at) {
  if (next.pickup?.acknowledged_at) return;
  // Older tasks did not save assignment deadlines. Preserve unavailable dates.
  next.pickup = { role: next.status === 'in_review' ? 'reviewer' : 'implementer', actor, assigned_at: null, due_at: null,
    ...next.pickup, acknowledged_at: at };
}

export function updateWorkflow(current, next, args, actor) {
  const { action, waiting_for, pickup_timeout_ms } = args;
  const at = next.event.at;
  if (['running', 'stop_requested'].includes(current.automatic_run?.state) && ['assign', 'submit', 'block', 'resume', 'acknowledge'].includes(action)) {
    throw new Error('The automatic worker owns this worktree. Request stop_pickup and wait for it to stop before transferring or submitting the task.');
  }
  const settings = { ...(args.model !== undefined && { model: args.model }), ...(args.reasoning_effort !== undefined && { reasoning_effort: args.reasoning_effort }) };
  if (Object.keys(settings).length && !(action === 'assign' && args.agent === 'codex')) throw new Error('Model settings apply only when assigning development to Codex.');
  if (pickup_timeout_ms !== undefined && !['assign', 'submit', 'request_changes'].includes(action)) {
    throw new Error('pickup_timeout_ms applies to a new assignment, review or rework request.');
  }
  if ((action === 'block') !== Boolean(waiting_for)) throw new Error('Provide waiting_for on block only.');
  if (['acknowledge', 'block', 'resume'].includes(action) && actor !== currentOwner(current)) {
    throw new Error('Only the current assigned implementer or reviewer can change their availability.');
  }
  switch (action) {
    case 'assign':
    case 'request_changes':
    case 'submit':
      next.waiting = null;
      next.pickup = action === 'submit' ? pickup('reviewer', args.agent, at, pickup_timeout_ms)
        : pickup('implementer', next.implementer, at, pickup_timeout_ms);
      next.pickup.assignment_revision = next.revision;
      if (action === 'assign') next.worker_settings = settings;
      break;
    case 'stop_pickup':
      if (actor !== current.lead && actor !== current.implementer) throw new Error('Only the lead or implementer can stop a pickup.');
      if (current.automatic_run?.state !== 'running') throw new Error('No running automatic pickup is available to stop.');
      next.automatic_run = { ...current.automatic_run, state: 'stop_requested' };
      break;
    case 'acknowledge':
      if (current.pickup?.acknowledged_at) throw new Error('This assignment already has a pickup receipt.');
      acknowledge(next, actor, at);
      break;
    case 'block':
      if (current.waiting) throw new Error('This task already records a wait. Resume it before opening another.');
      acknowledge(next, actor, at);
      next.waiting = { actor, waiting_for, reason: args.note, since: at };
      next.event.waiting_for = waiting_for;
      break;
    case 'resume':
      if (!current.waiting) throw new Error('This task has no recorded wait.');
      next.waiting = null;
      break;
    case 'progress':
      if (actor === currentOwner(current)) acknowledge(next, actor, at);
      break;
    case 'human_intervention':
      if (actor !== current.lead && actor !== currentOwner(current)) throw new Error('Only the lead or currently assigned worker can record an observed human intervention.');
      break;
    case 'approve':
      next.waiting = null;
      next.pickup = null;
      break;
  }
}

export function attention(task, now = Date.now()) {
  const owner = currentOwner(task);
  if (!owner) return { state: 'none' };
  if (['running', 'stop_requested'].includes(task.automatic_run?.state)) {
    try { process.kill(task.automatic_run.pid, 0); } catch (error) {
      if (error.code === 'ESRCH') return { state: 'needs_human', actor: owner, reason: 'Pickup supervisor disappeared. Inspect its worktree and processes. Start a separate task for recovery.' };
    }
    return { state: task.automatic_run.state, actor: owner, since: task.automatic_run.started_at };
  }
  if (task.waiting) return { state: task.waiting.waiting_for === 'human' ? 'needs_human' : 'blocked', ...task.waiting };
  if (!task.pickup) return { state: 'receipt_unknown', actor: owner };
  if (task.pickup.acknowledged_at) return { state: 'acknowledged', ...task.pickup };
  const overdue = task.pickup.due_at && now >= Date.parse(task.pickup.due_at);
  return { state: overdue ? 'pickup_overdue' : 'awaiting_acknowledgement', ...task.pickup };
}

export async function taskSummary(repository, root, args, signal) {
  const all = new Map([[root.task_id, root]]);
  for (const entry of await entries(repository.tasks)) {
    signal?.throwIfAborted();
    if (!entry.isDirectory() || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(entry.name) || entry.name === root.task_id) continue;
    const directory = join(repository.tasks, entry.name);
    const task = await withManualReceipt(await readTask(directory), directory);
    if (task) all.set(task.task_id, task);
  }
  const children = new Map();
  for (const task of all.values()) {
    if (!task.parent_task_id) continue;
    if (!children.has(task.parent_task_id)) children.set(task.parent_task_id, []);
    children.get(task.parent_task_id).push(task);
  }
  const tasks = [];
  const queue = [root];
  const seen = new Set();
  let waitingForMerge = 0;
  let firstAssignment = Infinity;
  let lastMerge = 0;
  let rework = 0;
  let interventions = 0;
  const status_counts = {};
  for (const task of queue) {
    signal?.throwIfAborted();
    if (seen.has(task.task_id)) throw new Error('Cycle detected in task family.');
    seen.add(task.task_id);
    const descendants = children.get(task.task_id) ?? [];
    queue.push(...descendants.sort((a, b) => a.task_id.localeCompare(b.task_id)));
    const events = await readTaskEvents(join(repository.tasks, task.task_id), task.revision, signal);
    const assigned = events.find(e => e.action === 'assign')?.at ?? null;
    const merged = events.find(e => e.action === 'record_merge')?.at ?? null;
    // A parent used purely to group children has no implementation of its own.
    if (assigned || !descendants.length) {
      if (!assigned || !merged) waitingForMerge++;
      if (assigned) firstAssignment = Math.min(firstAssignment, Date.parse(assigned));
      if (merged) lastMerge = Math.max(lastMerge, Date.parse(merged));
    }
    const changes = events.filter(e => e.action === 'request_changes').length;
    const humans = events.filter(e => e.action === 'human_intervention').length;
    rework += changes;
    interventions += humans;
    status_counts[task.status] = (status_counts[task.status] ?? 0) + 1;
    tasks.push({
      task_id: task.task_id, parent_task_id: task.parent_task_id ?? null, revision: task.revision,
      status: task.status, lead: task.lead, implementer: task.implementer,
      depends_on: task.depends_on ?? [], pending_dependencies: (task.depends_on ?? []).filter(id => !all.has(id) || !delivered(all.get(id))),
      attention: attention(task), first_assigned_at: assigned, merge_recorded_at: merged,
      assignment_to_recorded_merge_ms: assigned && merged ? Date.parse(merged) - Date.parse(assigned) : null,
      rework_rounds: changes, recorded_human_interventions: humans,
    });
  }
  const elapsed = waitingForMerge === 0 && Number.isFinite(firstAssignment) ? lastMerge - firstAssignment : null;
  const result = { task_id: root.task_id, tasks, status_counts, metrics: {
    assignment_to_recorded_merge_ms: elapsed, rework_rounds: rework, recorded_human_interventions: interventions,
    delivery_tasks_incomplete: waitingForMerge,
  } };
  if (Object.keys(args).some(key => key.startsWith('baseline_'))) {
    if (args.baseline_elapsed_ms === undefined || !args.baseline_reference) throw new Error('Provide baseline_elapsed_ms and baseline_reference together for a reported single-agent comparison.');
    result.comparison = { source: 'caller_reported_single_agent', reference: args.baseline_reference, agent: args.baseline_agent ?? null,
      baseline_elapsed_ms: args.baseline_elapsed_ms, elapsed_ms_saved: elapsed === null ? null : args.baseline_elapsed_ms - elapsed };
    if (args.baseline_human_interventions !== undefined) {
      result.comparison.baseline_human_interventions = args.baseline_human_interventions;
      result.comparison.fewer_recorded_human_interventions = elapsed === null ? null : args.baseline_human_interventions - interventions;
    }
    if (args.baseline_rework_rounds !== undefined) {
      result.comparison.baseline_rework_rounds = args.baseline_rework_rounds;
      result.comparison.fewer_rework_rounds = elapsed === null ? null : args.baseline_rework_rounds - rework;
    }
  }
  return result;
}
