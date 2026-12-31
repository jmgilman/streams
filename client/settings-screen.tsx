import {
  type PluginSurfaceProps,
  type ProjectRef,
  useProject,
  useProjects,
  useSettings,
} from "@getpaseo/plugin/client";
import {
  Loading,
  ProjectIcon,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { type StreamsSettingsValues, streamsSettings } from "../shared/contracts";

const INPUT_SAVE_DEBOUNCE_MS = 600;
const BYTES_PER_MB = 1024 * 1024;

function formatMb(bytes: number): string {
  const mb = bytes / BYTES_PER_MB;
  return Number.isInteger(mb) ? String(mb) : mb.toFixed(1);
}

function ProjectToggleRow({
  projectRef,
  allowedProjects,
  disabled,
  onToggle,
}: {
  projectRef: ProjectRef;
  allowedProjects: readonly string[];
  disabled: boolean;
  onToggle: (rootPath: string, enabled: boolean) => void;
}) {
  const proj = useProject(projectRef, (p) => ({
    displayName: p.displayName,
    rootPath: p.rootPath,
  }));
  if (!proj) return null;
  const isEnabled = allowedProjects.includes(proj.rootPath);
  return (
    <View style={{ flexDirection: "row", alignItems: "center" }}>
      <View style={{ paddingLeft: 12 }}>
        <ProjectIcon project={projectRef} size={16} displayName={proj.displayName} />
      </View>
      <View style={{ flex: 1 }}>
        <SettingsSwitch
          label={proj.displayName}
          hint={proj.rootPath}
          value={isEnabled}
          disabled={disabled}
          onValueChange={(checked) => onToggle(proj.rootPath, checked)}
        />
      </View>
    </View>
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
  const [branchPrefixError, setBranchPrefixError] = useState<string | null>(null);
  const [maxSizeError, setMaxSizeError] = useState<string | null>(null);

  const timersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  useEffect(() => {
    return () => {
      for (const timer of Object.values(timersRef.current)) {
        clearTimeout(timer);
      }
    };
  }, []);

  const commitPatch = async (patch: Partial<StreamsSettingsValues>) => {
    const { values: cur, revision: rev, save: saveFn, saveError: err } = latestRef.current;
    const ok = await saveFn({ ...cur, ...patch }, rev);
    if (!ok) {
      toast.show(err ?? "Failed to save Streams settings", { variant: "error" });
    }
  };

  const scheduleCommit = (field: string, patch: Partial<StreamsSettingsValues>) => {
    clearTimeout(timersRef.current[field]);
    timersRef.current[field] = setTimeout(() => {
      delete timersRef.current[field];
      void commitPatch(patch);
    }, INPUT_SAVE_DEBOUNCE_MS);
  };

  const toggleProject = async (rootPath: string, enabled: boolean) => {
    const curAllowed = latestRef.current.values.allowedProjects;
    const next = enabled
      ? Array.from(new Set([...curAllowed, rootPath]))
      : curAllowed.filter((p) => p !== rootPath);
    await commitPatch({ allowedProjects: next });
  };

  const enabledCount = values.allowedProjects.length;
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
                  allowedProjects={values.allowedProjects}
                  disabled={saving}
                  onToggle={(rootPath, checked) => void toggleProject(rootPath, checked)}
                />
              ))
            )}
          </SettingsCard>
        </SettingsSection>
      ) : null}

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
                clearTimeout(timersRef.current.storeRoot);
                setStoreRootError("Store root cannot be empty.");
                return;
              }
              setStoreRootError(null);
              if (trimmed !== latestRef.current.values.storeRoot) {
                scheduleCommit("storeRoot", { storeRoot: trimmed });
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
                clearTimeout(timersRef.current.branchPrefix);
                setBranchPrefixError("Branch prefix cannot be empty.");
                return;
              }
              setBranchPrefixError(null);
              if (trimmed !== latestRef.current.values.branchPrefix) {
                scheduleCommit("branchPrefix", { branchPrefix: trimmed });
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
                clearTimeout(timersRef.current.maxSyncFileBytes);
                setMaxSizeError("Enter a number between 0.1 and 100 MB.");
                return;
              }
              setMaxSizeError(null);
              const bytes = Math.round(parsed * BYTES_PER_MB);
              if (bytes !== latestRef.current.values.maxSyncFileBytes) {
                scheduleCommit("maxSyncFileBytes", { maxSyncFileBytes: bytes });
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
                scheduleCommit("distillProvider", { distillProvider: trimmed });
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
