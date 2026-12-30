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
import { Text } from "react-native";
import { streamsSettings } from "../shared/contracts";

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
    <SettingsSwitch
      label={proj.displayName}
      hint={proj.rootPath}
      value={isEnabled}
      disabled={disabled}
      onValueChange={(checked) => onToggle(proj.rootPath, checked)}
    />
  );
}

export function StreamsSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(streamsSettings);
  const projectRefs = useProjects();
  const toast = useToast();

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

  const { values, revision, saving } = settings;

  const update = async (patch: Partial<typeof values>) => {
    const ok = await settings.save({ ...values, ...patch }, revision);
    if (!ok) {
      toast.show(settings.saveError ?? "Failed to save Streams settings", { variant: "error" });
    }
  };

  const toggleProject = async (rootPath: string, enabled: boolean) => {
    const next = enabled
      ? Array.from(new Set([...values.allowedProjects, rootPath]))
      : values.allowedProjects.filter((p) => p !== rootPath);
    await update({ allowedProjects: next });
  };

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
              void update({ scopeMode: next === "all" ? "all" : "allowlist" })
            }
          />
        </SettingsCard>
      </SettingsSection>

      {values.scopeMode === "allowlist" ? (
        <SettingsSection title="Enabled Projects">
          <SettingsCard>
            {projectRefs.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, padding: 12 }}>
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
            hint="Local directory holding standalone single-branch orphan clones and staging scratch."
            initialValue={values.storeRoot}
            disabled={saving}
            onChangeText={(next) => {
              if (next.trim()) void update({ storeRoot: next.trim() });
            }}
          />
          <SettingsInput
            label="Orphan branch prefix"
            hint="Branch name will be <prefix>/<login>."
            initialValue={values.branchPrefix}
            disabled={saving}
            onChangeText={(next) => {
              if (next.trim()) void update({ branchPrefix: next.trim() });
            }}
          />
          <SettingsSwitch
            label="Auto-sync orphan branch"
            hint="Commit & push changes to the orphan branch after a short quiet window."
            value={values.autoSync}
            disabled={saving}
            onValueChange={(checked) => void update({ autoSync: checked })}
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
            onValueChange={(checked) => void update({ autoDistill: checked })}
          />
          <SettingsInput
            label="Distiller provider/model (optional)"
            hint="Leave blank to auto-pick a fast model on the agent's provider (e.g. omp/google-ai-ultra/gemini-3.5-flash-lite)."
            initialValue={values.distillProvider}
            disabled={saving}
            onChangeText={(next) => void update({ distillProvider: next.trim() })}
          />
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
