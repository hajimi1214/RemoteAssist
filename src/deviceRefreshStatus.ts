/** Reports signaling/API reachability when an independent service probe or device-list request succeeds. */
export function serviceReachableAfterDeviceRefresh(serviceProbeOk: boolean, listOk: boolean): boolean {
  return serviceProbeOk || listOk;
}

/** Keep device-list refresh feedback independent from service/API reachability. */
export function deviceRefreshErrorAfterListResult(listOk: boolean, failureMessage = ""): string {
  return listOk ? "" : failureMessage;
}
