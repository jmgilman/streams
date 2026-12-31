import {
  type PluginSurfaceProps,
  type ProjectRef,
  useProject,
  useProjects,
  useSettings,
} from "@getpaseo/plugin/client";
import {
  Loading,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { ScrollView, Text } from "react-native";
import { type StreamsSettingsValues, streamsSettings } from "../shared/contracts";

const INPUT_SAVE_DEBOUNCE_MS = 600;
const BYTES_PER_MB = 1024 * 1024;

function formatMb(bytes: number): string {
  const mb = bytes / BYTES_PER_MB;
  return Number.isInteger(mb) ? String(mb) : mb.toFixed(1);
}

function normalizeRoot(path: string): string {
  return path.replace(/\/+$/, "");
}

function matchesProjectRoot(entry: string, rootPath: string): boolean {
  const normEntry = normalizeRoot(entry);
  const normRoot = normalizeRoot(rootPath);
  if (normEntry === normRoot) return true;
  if (normEntry.startsWith("~/")) {
    return normRoot.endsWith(normEntry.slice(1));
  }
  return false;
}

function ProjectToggleRow({
  projectRef,
  selectedPaths,
  hintSuffix,
  disabled,
  onToggle,
}: {
  projectRef: ProjectRef;
  selectedPaths: readonly string[];
  hintSuffix?: (rootPath: string, isEnabled: boolean) => string | null;
  disabled: boolean;
  onToggle: (rootPath: string, enabled: boolean) => void;
}) {
  const proj = useProject(projectRef, (p) => ({
    displayName: p.displayName,
    rootPath: p.rootPath,
  }));
  if (!proj) return null;
  const isEnabled = selectedPaths.some((p) => matchesProjectRoot(p, proj.rootPath));
  const suffix = hintSuffix?.(proj.rootPath, isEnabled);
  return (
    <SettingsSwitch
      label={proj.displayName}
      hint={suffix ? `${proj.rootPath} · ${suffix}` : proj.rootPath}
      value={isEnabled}
      disabled={disabled}
      onValueChange={(checked) => onToggle(proj.rootPath, checked)}
    />
  );
}

function StreamsSettingsForm({
  values,
  revision,
  saving,
  save,
  saveError,
  theme,
}: {
  values: StreamsSettingsValues;
  revision: string;
  saving: boolean;
  save: (next: StreamsSettingsValues, expectedRevision: string) => Promise<boolean>;
  saveError: string | null;
  theme: PluginSurfaceProps["theme"];
}) {
  const projectRefs = useProjects();
  const toast = useToast();

  // Keep latest persisted state in refs so debounced saves never overwrite concurrent toggle edits or use stale revisions.
  const latestRef = useRef({ values, revision, save, saveError });
  latestRef.current = { values, revision, save, saveError };

  const [storeRootError, setStoreRootError] = useState<string | null>(null);
  const [workspaceRootError, setWorkspaceRootError] = useState<string | null>(null);
  const [branchPrefixError, setBranchPrefixError] = useState<string | null>(null);
  const [maxSizeError, setMaxSizeError] = useState<string | null>(null);

  // Single coalesced pending patch + single timer prevents concurrent revision conflicts and flushes on unmount.
  const pendingPatchRef = useRef<Partial<StreamsSettingsValues>>({});
  const timerRef = useRef<NodeJS.Timeout | undefined>(undefined);

  const commitPatch = async (patch: Partial<StreamsSettingsValues>) => {
    const merged = { ...pendingPatchRef.current, ...patch };
    pendingPatchRef.current = {};
    clearTimeout(timerRef.current);
    timerRef.current = undefined;
    if (Object.keys(merged).length === 0) return;

    const { values: cur, revision: rev, save: saveFn } = latestRef.current;
    const ok = await saveFn({ ...cur, ...merged }, rev);
    if (!ok) {
      toast.show(latestRef.current.saveError ?? "Failed to save Streams settings", {
        variant: "error",
      });
    }
  };

  const scheduleCommit = (patch: Partial<StreamsSettingsValues>) => {
    pendingPatchRef.current = { ...pendingPatchRef.current, ...patch };
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = undefined;
      void commitPatch({});
    }, INPUT_SAVE_DEBOUNCE_MS);
  };

  useEffect(() => {
    return () => {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
      if (Object.keys(pendingPatchRef.current).length > 0) {
        void commitPatch({});
      }
    };
  }, []);

  const toggleProjectInList = async (
    field: "allowedProjects" | "composeProjects",
    rootPath: string,
    enabled: boolean,
  ) => {
    const current = latestRef.current.values[field];
    const filtered = current.filter((p) => !matchesProjectRoot(p, rootPath));
    const next = enabled ? [...filtered, rootPath] : filtered;
    await commitPatch({ [field]: next });
  };

  const enabledCount = values.allowedProjects.length;
  const composedCount = values.composeProjects.length;
  const mutedSize = theme.fontSize?.sm ?? 12;

  return (
    <>
      <SettingsSection title="Scope">
        <SettingsCard>
          <SettingsSelect
            label="Activation mode"
            hint="Use Allowlist while dogfooding so only selected projects materialize streams."
            value={values.scopeMode}
            disabled={saving}
            options={[
              { label: "Allowlist (selected projects only)", value: "allowlist" },
              { label: "All projects", value: "all" },
            ]}
            onValueChange={(next) =>
              void commitPatch({ scopeMode: next === "all" ? "all" : "allowlist" })
            }
          />
        </SettingsCard>
      </SettingsSection>

      {values.scopeMode === "allowlist" ? (
        <SettingsSection
          title="Enabled Projects"
          trailing={
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: mutedSize }}>
              {enabledCount} enabled
            </Text>
          }
        >
          <SettingsCard>
            {projectRefs.length === 0 ? (
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: mutedSize,
                  padding: 12,
                }}
              >
                No Paseo projects registered yet.
              </Text>
            ) : (
              projectRefs.map((ref) => (
                <ProjectToggleRow
                  key={ref.key}
                  projectRef={ref}
                  selectedPaths={values.allowedProjects}
                  disabled={saving}
                  onToggle={(rootPath, checked) =>
                    void toggleProjectInList("allowedProjects", rootPath, checked)
                  }
                />
              ))
            )}
          </SettingsCard>
        </SettingsSection>
      ) : null}

      <SettingsSection
        title="Multi-Repo Workspaces"
        trailing={
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: mutedSize }}>
            {composedCount} enabled
          </Text>
        }
      >
        <SettingsCard>
          <SettingsInput
            label="Composed workspaces directory"
            hint="New workspaces in toggled projects below become isolated multi-repo copies (one detached git worktree per sub-repo, shared top-level files symlinked). Existing workspaces are not moved."
            initialValue={values.workspaceRoot}
            placeholder="~/.streams/ws"
            error={workspaceRootError}
            onChangeText={(next) => {
              const trimmed = next.trim();
              if (!trimmed) {
                delete pendingPatchRef.current.workspaceRoot;
                setWorkspaceRootError("Workspace directory cannot be empty.");
                return;
              }
              setWorkspaceRootError(null);
              if (trimmed !== latestRef.current.values.workspaceRoot) {
                scheduleCommit({ workspaceRoot: trimmed });
              }
            }}
          />
        </SettingsCard>
        <SettingsCard>
          {projectRefs.length === 0 ? (
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: mutedSize,
                padding: 12,
              }}
            >
              No Paseo projects registered yet.
            </Text>
          ) : (
            projectRefs.map((ref) => (
              <ProjectToggleRow
                key={ref.key}
                projectRef={ref}
                selectedPaths={values.composeProjects}
                hintSuffix={(rootPath, isEnabled) =>
                  isEnabled &&
                  values.scopeMode === "allowlist" &&
                  !values.allowedProjects.some((p) => matchesProjectRoot(p, rootPath))
                    ? "compose only (Streams off)"
                    : null
                }
                disabled={saving}
                onToggle={(rootPath, checked) =>
                  void toggleProjectInList("composeProjects", rootPath, checked)
                }
              />
            ))
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Storage & Sync">
        <SettingsCard>
          <SettingsInput
            label="Store root"
            hint="Local directory for orphan clones and staging scratch. Existing clones are not migrated automatically."
            initialValue={values.storeRoot}
            placeholder="~/.streams"
            error={storeRootError}
            onChangeText={(next) => {
              const trimmed = next.trim();
              if (!trimmed) {
                delete pendingPatchRef.current.storeRoot;
                setStoreRootError("Store root cannot be empty.");
                return;
              }
              setStoreRootError(null);
              if (trimmed !== latestRef.current.values.storeRoot) {
                scheduleCommit({ storeRoot: trimmed });
              }
            }}
          />
          <SettingsInput
            label="Orphan branch prefix"
            hint="Remote branch name is <prefix>/<login>. Existing remote branches are not renamed automatically."
            initialValue={values.branchPrefix}
            placeholder="streams"
            error={branchPrefixError}
            onChangeText={(next) => {
              const trimmed = next.trim();
              if (!trimmed) {
                delete pendingPatchRef.current.branchPrefix;
                setBranchPrefixError("Branch prefix cannot be empty.");
                return;
              }
              setBranchPrefixError(null);
              if (trimmed !== latestRef.current.values.branchPrefix) {
                scheduleCommit({ branchPrefix: trimmed });
              }
            }}
          />
          <SettingsInput
            label="Max synced scratch file size (MB)"
            hint="Files larger than this threshold stay local-only and are excluded from orphan-branch commits."
            initialValue={formatMb(values.maxSyncFileBytes)}
            placeholder="2"
            error={maxSizeError}
            onChangeText={(next) => {
              const trimmed = next.trim();
              const parsed = Number.parseFloat(trimmed);
              if (!trimmed || !Number.isFinite(parsed) || parsed <= 0 || parsed > 100) {
                delete pendingPatchRef.current.maxSyncFileBytes;
                setMaxSizeError("Enter a number between 0.1 and 100 MB.");
                return;
              }
              setMaxSizeError(null);
              const bytes = Math.round(parsed * BYTES_PER_MB);
              if (bytes !== latestRef.current.values.maxSyncFileBytes) {
                scheduleCommit({ maxSyncFileBytes: bytes });
              }
            }}
          />
          <SettingsSwitch
            label="Auto-sync orphan branch"
            hint="Commit & push changes to the orphan branch after a short quiet window."
            value={values.autoSync}
            disabled={saving}
            onValueChange={(checked) => void commitPatch({ autoSync: checked })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Background Distillation">
        <SettingsCard>
          <SettingsSwitch
            label="Auto-distill thread notes"
            hint="Automatically distill refined thread continuation notes (and brief updates) in the background after substantive turns."
            value={values.autoDistill}
            disabled={saving}
            onValueChange={(checked) => void commitPatch({ autoDistill: checked })}
          />
          <SettingsInput
            label="Distiller provider/model (optional)"
            hint="Leave blank to auto-pick a fast model on the agent's provider (e.g. omp/google-ai-ultra/gemini-3.5-flash-lite)."
            initialValue={values.distillProvider}
            placeholder="Auto"
            onChangeText={(next) => {
              const trimmed = next.trim();
              if (trimmed !== latestRef.current.values.distillProvider) {
                scheduleCommit({ distillProvider: trimmed });
              }
            }}
          />
        </SettingsCard>
      </SettingsSection>
    </>
  );
}

export function StreamsSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(streamsSettings);

  if (settings.status === "loading") {
    return <Loading />;
  }

  if (settings.status !== "ready") {
    return (
      <Text style={{ color: theme.colors.statusDanger }}>
        Settings error: {settings.error}
      </Text>
    );
  }

  return (
    <StreamsSettingsForm
      values={settings.values}
      revision={settings.revision}
      saving={settings.saving}
      save={settings.save}
      saveError={settings.saveError}
      theme={theme}
    />
  );
}

export function StreamsSettingsPage(props: PluginSurfaceProps) {
  const { theme, layout } = props;
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 14 : 24,
        maxWidth: 760,
        width: "100%",
        alignSelf: "center",
        gap: 16,
      }}
    >
      <StreamsSettingsScreen {...props} />
    </ScrollView>
  );
}
