import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { z } from "zod";
import { REPO_DIFF_PANEL_ID, RepoDiffPanel } from "./client/repos-panel";
import { StreamsSettingsPage, StreamsSettingsScreen } from "./client/settings-screen";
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
      title: "Workstreams",
      Component: StreamsScreen,
    }),
    client.addScreen({
      id: "settings",
      title: "Workstreams Settings",
      Component: StreamsSettingsPage,
    }),
    client.addSidebarHeaderItem({
      id: "streams",
      title: "Workstreams",
      Component: StreamsSidebarItem,
    }),
    client.addSettingsScreen({
      id: "streams",
      title: "Workstreams",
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
      id: "browse-streams",
      title: "Browse All Streams",
      icon: "Layers",
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: "streams" });
      },
    }),
    client.addCommandCenterItem({
      id: "open-streams-settings",
      title: "Workstreams Settings",
      icon: "Settings",
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: "settings" });
      },
    }),
  ];

  return () => {
    for (const stop of cleanups) {
      stop();
    }
  };
}
