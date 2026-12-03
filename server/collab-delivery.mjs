import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { checkRecipes, verifyCheck } from './collab-evidence.mjs';
import { saveRevision } from './collab-store.mjs';
import { git, listWorktrees } from './worktree-manager.mjs';

export const checkSchema = { type: 'string', enum: checkRecipes };
export function deliveryDefinitions(define) {
  return [define('deliver', 'Verify the submitted commit, record a human merge, remove the clean shared worktree, or archive the delivered task.',
    { action: { type: 'string', enum: ['verify', 'record_merge', 'cleanup', 'archive'] },
      recipe: checkSchema, target_branch: { type: 'string', minLength: 1, maxLength: 240 },
      task_id: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,39}$' },
      expected_revision: { type: 'integer', minimum: 1, maximum: 99999998 } }, ['task_id', 'expected_revision', 'action'])];
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

async function isAncestor(root, earlier, later, signal) {
  const { code } = await git(root, ['--no-replace-objects', 'merge-base', '--is-ancestor', earlier, later], signal, [0, 1]);
  return code === 0;
}

async function commitAt(root, ref, signal) {
  const { stdout } = await git(root, ['--no-replace-objects', 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], signal);
  return stdout.trim();
}

async function observeTarget(root, branch, approved, signal) {
  const ref = 'refs/heads/' + branch;
  check(!branch.startsWith('-') && !branch.startsWith('codex-bridge/'), 'Select a local integration branch outside the managed worktree branches.');
  check((await git(root, ['check-ref-format', ref], signal, [0, 1])).code === 0, 'Invalid target branch.');
  const tip = await commitAt(root, ref, signal);
  check(await isAncestor(root, approved, tip, signal), 'The target branch does not contain the exact approved commit.');
  return tip;
}

// The first commit on the observed target's first-parent history that contains the submission.
// The target can have moved on after the merge. Its present tip alone would misidentify the merge.
async function integrationCommit(root, tip, approved, signal) {
  if (tip === approved) return tip;
  const { stdout } = await git(root, ['--no-replace-objects', 'rev-list', '--count', '--first-parent', tip], signal);
  let last = 0;
  let end = Number(stdout);
  while (end - last > 1) {
    const depth = Math.floor((last + end) / 2);
    if (await isAncestor(root, approved, tip + '~' + depth, signal)) last = depth;
    else end = depth;
  }
  return last ? commitAt(root, tip + '~' + last, signal) : tip;
}

async function cleanSharedTree(repository, current, signal) {
  const { target_branch, approved_commit } = current.delivery;
  await observeTarget(repository.root, target_branch, approved_commit, signal);
  const storage = await realpath(repository.worktrees).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return repository.worktrees;
  });
  const expected = join(storage, current.task_slug);
  check(expected !== repository.root, 'Call cleanup from a separate worktree, such as the main workspace.');
  const tree = (await listWorktrees(repository.root, signal, repository.worktrees)).find(item => item.task_slug === current.task_slug);
  if (!tree) {
    const present = await lstat(expected).catch(error => { if (error.code !== 'ENOENT') throw error; });
    const recorded = (await git(repository.root, ['worktree', 'list', '--porcelain', '-z'], signal)).stdout.split('\0').includes('worktree ' + expected);
    check(!present && !recorded, 'The shared worktree registration or path changed. Inspect it before cleanup.');
    return 'already_absent';
  }
  check(tree.worktree_path === expected && await realpath(expected) === expected && tree.branch_name === current.submission.branch,
    'The shared worktree location or branch differs from the approved submission.');
  check(await commitAt(expected, 'HEAD', signal) === approved_commit, 'The worktree HEAD differs from the approved commit.');
  const status = await git(expected, ['--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none'], signal);
  check(!status.stdout, 'The worktree has changed, untracked, or ignored files. Preserve them before cleanup.');
  await git(repository.root, ['worktree', 'remove', '--', expected], signal);
  return 'removed';
}

export async function deliverTask(repository, directory, current, args, actor, signal) {
  const { action, target_branch } = args;
  check(Boolean(target_branch) === (action === 'record_merge'), 'Provide target_branch only for record_merge.');
  check(!args.recipe || action === 'verify', 'Provide recipe only for verify.');
  const recipe = args.recipe ?? current.required_check;
  check(actor === current.lead || (action === 'verify' && actor === current.submission?.reviewer),
    'Delivery requires the task lead. The assigned reviewer can also run a check.');
  if (current.revision !== args.expected_revision) {
    const previous = current.event;
    if (args.expected_revision + 1 === current.revision && previous.actor === actor && previous.action === action &&
        previous.recipe === (action === 'verify' ? recipe : undefined) && previous.target_branch === target_branch) return current;
    throw new Error('Task revision changed. Read the current task and decide whether to retry.');
  }
  const event = { actor, action, at: new Date().toISOString(), note: action };
  const next = { ...current, revision: current.revision + 1, event };
  if (action === 'verify') {
    check(['in_review', 'approved'].includes(current.status), 'Run a check on a submitted or approved commit.');
    check(checkRecipes.includes(recipe), 'Choose a supported check recipe.');
    const result = await verifyCheck(repository, current, recipe, signal);
    next.checks = { ...current.checks, [recipe]: result };
    Object.assign(event, { at: result.finished_at, recipe, commit: result.commit, passed: result.passed });
  } else if (action === 'record_merge') {
    if (current.delivery?.target_branch === target_branch) return current;
    check(current.status === 'approved', 'Record a merge only after independent approval.');
    const approved = current.submission.commit;
    const head = await observeTarget(repository.root, target_branch, approved, signal);
    const integration = await integrationCommit(repository.root, head, approved, signal);
    Object.assign(event, { target_branch, target_head: head, approved_commit: approved, integration_commit: integration });
    next.delivery = { target_branch, target_head: head, approved_commit: approved, integration_commit: integration, recorded_at: event.at };
    next.status = 'merged';
  } else if (action === 'cleanup') {
    check(current.delivery, 'Record the human merge before cleanup.');
    if (current.delivery.cleanup_at) return current;
    const outcome = await cleanSharedTree(repository, current, signal);
    next.delivery = { ...current.delivery, cleanup_at: event.at, cleanup_outcome: outcome };
    event.outcome = outcome;
  } else if (action === 'archive') {
    if (current.status === 'archived') return current;
    check(current.status === 'merged' && current.delivery?.cleanup_at, 'Record the merge and clean the worktree before archiving.');
    next.status = 'archived';
    next.delivery = { ...current.delivery, archived_at: event.at };
  }
  // If cancellation arrives during Git cleanup, save its observed result. A retry also detects an absent worktree.
  if (action !== 'cleanup') signal?.throwIfAborted();
  check(await saveRevision(directory, next), 'Task revision changed. Read the current task and decide whether to retry.');
  return next;
}
