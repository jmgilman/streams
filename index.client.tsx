import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { z } from "zod";
import { REPO_DIFF_PANEL_ID, RepoDiffPanel, ReposPanel } from "./client/repos-panel";
import { StreamsSettingsScreen } from "./client/settings-screen";
import { StreamPanel } from "./client/stream-panel";
import { StreamsScreen } from "./client/streams-screen";

function StreamsSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Layers"
      active={currentScreen?.screenId === "streams"}
      onPress={() => openScreen({ screenId: "streams" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    client.addWorkspacePanel({
      id: "stream",
      title: "Stream",
      icon: "Layers",
      locations: ["explorer", "workspace"],
      minWidth: 280,
      Component: StreamPanel,
    }),
    client.addWorkspacePanel({
      id: "repos",
      title: "Repos",
      icon: "FolderGit2",
      locations: ["explorer", "workspace"],
      minWidth: 280,
      Component: ReposPanel,
    }),
    client.addWorkspacePanel({
      id: REPO_DIFF_PANEL_ID,
      title: "Repo Diff",
      icon: "FileDiff",
      locations: ["workspace"],
      params: z.object({ repo: z.string(), path: z.string().optional() }),
      identity: (params) => params.repo,
      Component: RepoDiffPanel,
    }),
    client.addScreen({
      id: "streams",
      title: "Streams",
      Component: StreamsScreen,
    }),
    client.addSidebarHeaderItem({
      id: "streams",
      title: "Streams",
      Component: StreamsSidebarItem,
    }),
    client.addSettingsScreen({
      id: "streams",
      title: "Streams",
      icon: "Layers",
      Component: StreamsSettingsScreen,
    }),
    client.addCommandCenterItem({
      id: "open-stream-panel",
      title: "Open Stream Panel",
      icon: "Layers",
      context: "workspace",
      onSelect({ workspaceLayout }) {
        workspaceLayout.explorer.show();
        workspaceLayout.open({ panelId: "stream" }, { placement: { type: "explorer" } });
      },
    }),
    client.addCommandCenterItem({
      id: "open-repos-panel",
      title: "Open Repos Panel (Changes per Repository)",
      icon: "FolderGit2",
      context: "workspace",
      onSelect({ workspaceLayout }) {
        workspaceLayout.explorer.show();
        workspaceLayout.open({ panelId: "repos" }, { placement: { type: "explorer" } });
      },
    }),
    client.addCommandCenterItem({
      id: "browse-streams",
      title: "Browse All Streams",
      icon: "Layers",
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: "streams" });
      },
    }),
  ];

  return () => {
    for (const stop of cleanups) {
      stop();
    }
  };
}
