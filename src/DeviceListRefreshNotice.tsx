import { StatusMessage } from "./ui";

export function DeviceListRefreshNotice({ error, onRefresh }: { error: string; onRefresh: () => Promise<void> }) {
  if (!error) return null;

  return <StatusMessage error>
    {error}
    <button type="button" className="secondary-action" onClick={() => void onRefresh()}>刷新设备</button>
  </StatusMessage>;
}
