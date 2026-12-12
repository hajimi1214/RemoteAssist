import type { View } from "./ux";

export function startRemoteAssist(navigate: (view: View) => void): void {
  navigate("Remote Assist");
}
