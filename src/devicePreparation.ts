export type DevicePreparationState = "preparing" | "failed";

export function selectDevicePreparationState(signedIn: boolean, deviceReady: boolean, serviceStatus: string): DevicePreparationState | null {
  if (!signedIn || deviceReady) return null;
  return serviceStatus === "Disconnected" ? "failed" : "preparing";
}
