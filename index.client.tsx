import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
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
