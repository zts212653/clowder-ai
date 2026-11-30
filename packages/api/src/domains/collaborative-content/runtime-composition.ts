import type { DormantPluginRuntimeComposition } from '../plugin/runtime-composition.js';
import type { ProjectContentOwnerService } from '../video-studio/content-owner/service.js';
import type { createWorkspaceContentSource } from '../workspace/workspace-content-source-factory.js';
import { readWorkspaceOfficeImport } from '../workspace/workspace-office-import.js';
import { readWorkspacePreviewSnapshot } from '../workspace/workspace-preview-snapshot.js';
import { EditorBridgeService } from './editor-bridge/service.js';
import { EditorSessionService } from './editor-session-service.js';
import { type ContentInspectionPort, NamedCatContentService } from './named-cat-content-service.js';
import { CollaborativePatchService, type ContentPatchMaterializerPort } from './patch-service.js';
import { createPluginEditorAuthority } from './plugin-editor-authority.js';
import { createPluginEditorWorker } from './plugin-editor-worker.js';
import type {
  VideoProjectScreeningService,
  VideoProjectSelfReviewService,
  VideoProjectService,
} from './ports/project-source.js';
import { OfficeProviderBindingStore } from './provider-binding-store.js';
import { SemanticOperationStore } from './semantic-operation-store.js';
import { WorkspaceEditorService } from './workspace-editor-service.js';
import { WorkspacePreviewService } from './workspace-preview-service.js';

/** F333 T5-B: the video project surface the Host injects through the project-source port. */
export interface ProjectSources {
  readonly projects: VideoProjectService;
  readonly screenings: VideoProjectScreeningService;
  readonly selfReviews: VideoProjectSelfReviewService;
  readonly projectMediaSource: ReturnType<typeof createWorkspaceContentSource>;
}

export function createCollaborativeContentComposition(options: {
  readonly dataDir: string;
  readonly ownerUserId: string;
  /** Content-owner instance shared with the video project composition (single store owner). */
  readonly owner: ProjectContentOwnerService;
  /** Supplied by the video domain's own composition; this module never imports its classes. */
  readonly projectSources: ProjectSources;
  readonly plugins: Pick<DormantPluginRuntimeComposition, 'inventoryStore' | 'contentEditors' | 'editorWorkers'>;
  readonly materializer?: ContentPatchMaterializerPort;
  readonly inspector?: ContentInspectionPort;
  readonly readSource?: (worktreeId: string, path: string) => Promise<Buffer>;
}) {
  const runtime = options.plugins.contentEditors;
  if (!runtime) throw new Error('F202 content editor runtime is required');
  const { owner } = options;
  const { projects, screenings, selfReviews, projectMediaSource } = options.projectSources;
  const bindings = new OfficeProviderBindingStore({ dataDir: options.dataDir });
  const { authority, surfaces } = createPluginEditorAuthority(runtime);
  const sessions = new EditorSessionService({ dataDir: options.dataDir, owner, bindings, authority });
  const semantic = createPluginEditorWorker(options.plugins.editorWorkers);
  const patches = new CollaborativePatchService({
    owner,
    sessions,
    semanticOperations: new SemanticOperationStore(options.dataDir),
    materializer: options.materializer ?? semantic,
  });
  const bridge = new EditorBridgeService({ owner, sessions, patches });
  const workspace = new WorkspaceEditorService({
    owner,
    ownerUserId: options.ownerUserId,
    bindings,
    sessions,
    inventory: options.plugins.inventoryStore,
    runtime,
    readSource: options.readSource ?? readWorkspaceOfficeImport,
  });
  const workspacePreview = new WorkspacePreviewService({
    inventory: options.plugins.inventoryStore,
    runtime,
    readSource: readWorkspacePreviewSnapshot,
  });
  const namedCats = new NamedCatContentService({
    ownerUserId: options.ownerUserId,
    sessions,
    owner,
    patches,
    inspector: options.inspector ?? semantic,
    workspace,
  });
  return {
    owner,
    projects,
    screenings,
    selfReviews,
    projectMediaSource,
    bindings,
    sessions,
    patches,
    bridge,
    surfaces,
    workspace,
    namedCats,
    workspacePreview,
  };
}
