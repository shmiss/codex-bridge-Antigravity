import { validateArguments } from './tools.mjs';
import { previewBaseline, createBaseline } from './workspace-baseline.mjs';
import { inspectWorkspace } from './workspace-inspect.mjs';

const workspace_path = { type: 'string', minLength: 1, maxLength: 4096, description: 'Absolute project directory.' };
const inspect = {
  name: 'collab_workspace_inspect',
  description: 'Check the Git root, starting commit, pending changes and options for direct or isolated development before delegating.',
  annotations: { readOnlyHint: true },
  inputSchema: { type: 'object', properties: { workspace_path }, required: ['workspace_path'], additionalProperties: false },
};
const baseline = {
  name: 'collab_workspace_baseline',
  description: 'Preview the exact files for a local initial commit in a plain directory. Show the preview to the user. Use create only after they approve that selection and pass its preview_id.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['workspace_path', 'action', 'files'],
    properties: {
      workspace_path,
      action: { type: 'string', enum: ['preview', 'create'] },
      files: { type: 'array', maxItems: 256, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 4096 }, description: 'Exact file paths relative to the workspace. An empty list requests an empty initial commit.' },
      preview_id: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'Required for create. Returned by preview.' },
    },
  },
};

export const workspaceTools = [inspect, baseline];

export async function callWorkspaceTool(name, args, signal) {
  const tool = workspaceTools.find(item => item.name === name);
  validateArguments(tool, args);
  if (tool === inspect) return inspectWorkspace(args.workspace_path, signal);
  if (args.action === 'preview') {
    if (args.preview_id) throw new Error('Use preview_id with create only.');
    return previewBaseline(args.workspace_path, args.files, signal);
  }
  if (!args.preview_id) throw new Error('Preview the selected files and obtain user confirmation before creating a baseline.');
  return createBaseline(args.workspace_path, args.files, args.preview_id, signal);
}
