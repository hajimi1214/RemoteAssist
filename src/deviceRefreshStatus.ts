/** Reports signaling/API reachability when either device refresh request succeeds. */
export function serviceReachableAfterDeviceRefresh(heartbeatOk: boolean, listOk: boolean): boolean {
  return heartbeatOk || listOk;
}
