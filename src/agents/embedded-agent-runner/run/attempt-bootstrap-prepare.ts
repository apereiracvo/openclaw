import { resolveRealpathOrAbsolute } from "../../../infra/boundary-path.js";
import { isEmbeddedMode } from "../../../infra/embedded-mode.js";
import { resolveUserPath } from "../../../utils.js";
import { buildBootstrapBudgetState, buildBootstrapInjectionStats } from "../../bootstrap-budget.js";
import {
  hasCompletedBootstrapTurn,
  makeBootstrapWarn,
  resolveBootstrapFilesForRun,
  resolveContextInjectionMode,
} from "../../bootstrap-files.js";
import {
  isPrimaryBootstrapRun,
  resolveWorkspaceBootstrapRouting,
} from "../../bootstrap-routing.js";
import { buildBootstrapContextForFiles } from "../../embedded-agent-helpers/bootstrap.js";
import type { EmbeddedContextFile } from "../../embedded-agent-helpers/context-file.js";
import { resolveEffectiveToolFsWorkspaceOnly } from "../../tool-fs-policy.js";
import { isUnreadableWorkspaceBootstrapFile } from "../../workspace-bootstrap-read.js";
import { resolveRunBootstrapWorkspaceDir } from "../../workspace-run.js";
import {
  DEFAULT_AGENTS_FILENAME,
  DEFAULT_BOOTSTRAP_FILENAME,
  isWorkspaceBootstrapPending,
  loadWorkspaceBootstrapFiles,
  type WorkspaceBootstrapFile,
} from "../../workspace.js";
import { log } from "../logger.js";
import { remapInjectedContextFilesToWorkspace } from "./attempt-setup.js";
import type { EmbeddedAttemptSetup } from "./attempt-setup.js";
import type { EmbeddedRunAttemptBase, EmbeddedRunAttemptParams } from "./types.js";

export async function prepareEmbeddedAttemptBootstrap(params: {
  attempt: Omit<EmbeddedRunAttemptBase, "workspaceDir" | "prompt" | "timeoutMs" | "runId"> &
    Pick<EmbeddedRunAttemptParams, "operation">;
  setup: Pick<
    EmbeddedAttemptSetup,
    "effectiveWorkspace" | "resolvedWorkspace" | "sessionAgentId"
  > & {
    prepStages?: Pick<EmbeddedAttemptSetup["prepStages"], "mark">;
  };
  hasReadTool: boolean;
  isRawModelRun: boolean;
}) {
  const { attempt } = params;
  const bootstrapWorkspaceDir = await resolveRunBootstrapWorkspaceDir({
    ...attempt,
    workspaceDir: params.setup.resolvedWorkspace,
    agentId: params.setup.sessionAgentId,
  });
  const bootstrapPromptWorkspaceDir =
    bootstrapWorkspaceDir === params.setup.resolvedWorkspace
      ? params.setup.effectiveWorkspace
      : bootstrapWorkspaceDir;
  const suppressAmbientContext =
    params.isRawModelRun || attempt.operation === "settled-tool-finalization";
  const contextInjectionMode = resolveContextInjectionMode(
    attempt.config,
    params.setup.sessionAgentId,
  );
  const bootstrapWarn = makeBootstrapWarn({
    sessionLabel: attempt.sessionKey ?? attempt.sessionId,
    workspaceDir: bootstrapWorkspaceDir,
    warn: (message) => log.warn(message),
  });
  const executionWorkspaceDir = attempt.sessionRoot ?? params.setup.resolvedWorkspace;
  const resolveWorkspaceBootstrapFiles = () =>
    resolveBootstrapFilesForRun({
      bootstrapUserProfileId: attempt.sessionUserProfileId,
      config: attempt.config,
      sessionKey: attempt.sessionKey,
      sessionId: attempt.sessionId,
      chatType: attempt.chatType,
      workspaceDir: bootstrapWorkspaceDir,
      executionWorkspaceDir,
      agentId: params.setup.sessionAgentId,
      warn: bootstrapWarn,
      contextMode: attempt.bootstrapContextMode,
      runKind: attempt.bootstrapContextRunKind,
    });
  let completedBootstrapTurn: boolean | undefined;
  const hasCompletedBootstrapTurnForAttempt = async () =>
    (completedBootstrapTurn ??= await hasCompletedBootstrapTurn(attempt.sessionTarget));
  const resolveBootstrapRouting = (bootstrapFiles?: readonly WorkspaceBootstrapFile[]) =>
    resolveWorkspaceBootstrapRouting({
      bootstrapContextRunKind: attempt.bootstrapContextRunKind,
      trigger: attempt.trigger,
      sessionKey: attempt.sessionKey,
      isCanonicalWorkspace: attempt.isCanonicalWorkspace,
      isWorkspaceBootstrapPending,
      bootstrapFiles,
      isPrimaryRun: isPrimaryBootstrapRun(attempt.sessionKey),
      effectiveWorkspace: params.setup.effectiveWorkspace,
      resolvedWorkspace: bootstrapWorkspaceDir,
      hasBootstrapFileAccess: params.hasReadTool,
    });
  const shouldProbeContinuationSkip =
    !suppressAmbientContext &&
    contextInjectionMode === "continuation-skip" &&
    (await hasCompletedBootstrapTurnForAttempt());
  let preloadedBootstrapFiles: WorkspaceBootstrapFile[] | undefined;
  let bootstrapRouting =
    shouldProbeContinuationSkip || suppressAmbientContext || contextInjectionMode === "never"
      ? await resolveBootstrapRouting()
      : undefined;
  if (
    !suppressAmbientContext &&
    contextInjectionMode !== "never" &&
    (bootstrapRouting === undefined || bootstrapRouting.bootstrapMode === "full")
  ) {
    preloadedBootstrapFiles = await resolveWorkspaceBootstrapFiles();
    bootstrapRouting = await resolveBootstrapRouting(preloadedBootstrapFiles);
  }
  bootstrapRouting ??= await resolveBootstrapRouting(preloadedBootstrapFiles);
  const bootstrapMode = bootstrapRouting.bootstrapMode;
  // Raw probes and isolated finalization must not load AGENTS/BOOTSTRAP
  // context even though finalization preserves the settled transcript.
  const effectiveContextInjectionMode = suppressAmbientContext ? "never" : contextInjectionMode;
  const bootstrapContextMode = attempt.bootstrapContextMode;
  const bootstrapContextRunKind = attempt.bootstrapContextRunKind ?? "default";
  const deliversCompleteWorkspaceContext = bootstrapRouting.deliversCompleteWorkspaceContext;
  const isContinuationTurn =
    bootstrapMode !== "full" &&
    effectiveContextInjectionMode === "continuation-skip" &&
    (await hasCompletedBootstrapTurnForAttempt());
  const shouldSkipBootstrapInjection =
    effectiveContextInjectionMode === "never" || isContinuationTurn;
  let hookAdjustedBootstrapFiles: WorkspaceBootstrapFile[] = [];
  let resolvedContextFiles: EmbeddedContextFile[] = [];
  if (!shouldSkipBootstrapInjection) {
    const bootstrapFiles = preloadedBootstrapFiles ?? (await resolveWorkspaceBootstrapFiles());
    // Selected provenance is separate from the native execution-project layer.
    // Neither the run workspace nor an arbitrary cwd can invent this fact.
    const executionAgentsRoot = attempt.executionAgentsRootDir;
    const executionProjectFiles: WorkspaceBootstrapFile[] = [];
    // Confinement owns all reads; a recorded root must match before layering.
    // Rootless unconstrained runs retain their existing selected instructions.
    if (
      executionAgentsRoot?.trim() &&
      !attempt.requireWorkspaceOnly &&
      !resolveEffectiveToolFsWorkspaceOnly({
        cfg: attempt.config,
        agentId: params.setup.sessionAgentId,
      }) &&
      (attempt.sessionRoot === undefined ||
        (attempt.sessionRoot.trim() &&
          resolveUserPath(attempt.sessionRoot) === resolveUserPath(executionAgentsRoot))) &&
      resolveRealpathOrAbsolute(bootstrapWorkspaceDir) !==
        resolveRealpathOrAbsolute(executionAgentsRoot) &&
      (!executionWorkspaceDir ||
        resolveRealpathOrAbsolute(executionWorkspaceDir) !==
          resolveRealpathOrAbsolute(executionAgentsRoot))
    ) {
      // The full resolver would load private project files, run bootstrap hooks
      // and replace the agent workspace's session snapshot. Keep load diagnostics.
      const files = await loadWorkspaceBootstrapFiles(executionAgentsRoot, [
        DEFAULT_AGENTS_FILENAME,
      ]);
      for (const file of files) {
        file.origin = { kind: "execution-project", rootPath: executionAgentsRoot };
      }
      executionProjectFiles.push(...files);
    }
    hookAdjustedBootstrapFiles = [...bootstrapFiles, ...executionProjectFiles];
    resolvedContextFiles = buildBootstrapContextForFiles(hookAdjustedBootstrapFiles, {
      config: attempt.config,
      agentId: params.setup.sessionAgentId,
      warn: bootstrapWarn,
    });
  }
  // Check both workspace layers after loading: an unreadable file must be retried next turn.
  const shouldRecordCompletedBootstrapTurn =
    !shouldSkipBootstrapInjection &&
    bootstrapContextMode !== "lightweight" &&
    bootstrapContextRunKind !== "cron" &&
    deliversCompleteWorkspaceContext &&
    !hookAdjustedBootstrapFiles.some(isUnreadableWorkspaceBootstrapFile) &&
    (bootstrapMode === "full" || effectiveContextInjectionMode === "continuation-skip");
  params.setup.prepStages?.mark("bootstrap-context");
  const injectedContextFiles = bootstrapRouting.includeBootstrapInSystemContext
    ? resolvedContextFiles
    : resolvedContextFiles.filter((file) => !/(^|[\\/])BOOTSTRAP\.md$/iu.test(file.path.trim()));
  // Injection accounting keys on the source path the bootstrap file was loaded
  // from, so it runs before the remap rewrites paths onto the prompt workspace.
  const bootstrapInjectionStats = buildBootstrapInjectionStats({
    bootstrapFiles: hookAdjustedBootstrapFiles,
    injectedFiles: injectedContextFiles,
  });
  const contextFiles = remapInjectedContextFilesToWorkspace({
    files: injectedContextFiles,
    sourceWorkspaceDir: bootstrapWorkspaceDir,
    targetWorkspaceDir: bootstrapPromptWorkspaceDir,
  });
  // Stats retain input order. Reports include suppressed BOOTSTRAP rows; budgets do not.
  const bootstrapBudgetFiles = bootstrapRouting.includeBootstrapInSystemContext
    ? bootstrapInjectionStats
    : bootstrapInjectionStats.filter(
        (_, index) => hookAdjustedBootstrapFiles[index]!.name !== DEFAULT_BOOTSTRAP_FILENAME,
      );
  const bootstrapBudget = buildBootstrapBudgetState({
    config: attempt.config,
    agentId: params.setup.sessionAgentId,
    files: bootstrapBudgetFiles,
    seenSignatures: attempt.bootstrapPromptWarningSignaturesSeen,
    previousSignature: attempt.bootstrapPromptWarningSignature,
  });
  const workspaceNotes: string[] = [];
  if (isEmbeddedMode()) {
    workspaceNotes.push(
      "Running in local embedded mode (no gateway). Most tools work locally. Gateway-dependent tools (canvas, nodes, cron, message, sessions_send, sessions_spawn, gateway) are unavailable. Subagent kill/steer require a gateway. Do not attempt to read gateway-specific files such as sessions.json, gateway.log, or gateway.pid.",
    );
  }

  return {
    ...bootstrapBudget,
    bootstrapMode,
    bootstrapCompleted: bootstrapRouting.bootstrapCompleted,
    contextFiles,
    bootstrapInjectionStats,
    shouldRecordCompletedBootstrapTurn,
    workspaceNotes,
  };
}
