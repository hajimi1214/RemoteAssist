/** Reports signaling/API reachability when either device refresh request succeeds. */
export function serviceReachableAfterDeviceRefresh(heartbeatOk: boolean, listOk: boolean): boolean {
  return heartbeatOk || listOk;
}

/** Keep device-list refresh feedback independent from heartbeat/API reachability. */
export function deviceRefreshErrorAfterListResult(listOk: boolean, failureMessage = ""): string {
  return listOk ? "" : failureMessage;
}
