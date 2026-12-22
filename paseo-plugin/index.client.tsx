import type { PluginClientContext } from "@getpaseo/plugin/client";
import { TowerSettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  return client.addSettingsScreen({
    id: "agent-tower-light",
    title: "Agent Tower Light",
    icon: "Lightbulb",
    Component: TowerSettingsScreen,
  });
}
