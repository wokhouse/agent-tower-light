import type { PluginServerContext } from "@getpaseo/plugin/server";
import { startTowerController } from "./server/controller";

export default function contribute(server: PluginServerContext) {
  return startTowerController(server);
}
