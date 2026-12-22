import type { PluginClientContext } from "@getpaseo/plugin/client";
import { TowerSidebarBridge } from "./client/remote-bridge";
import { TowerSettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  const disposeSettings = client.addSettingsScreen({
    id: "agent-tower-light",
    title: "Agent Tower Light",
    icon: "Lightbulb",
    Component: TowerSettingsScreen,
  });
  const disposeSidebar = client.addSidebarFooterItem({
    id: "agent-tower-light-bridge",
    title: "Tower Light",
    Component: TowerSidebarBridge,
  });

  return () => {
    disposeSidebar();
    disposeSettings();
  };
}
