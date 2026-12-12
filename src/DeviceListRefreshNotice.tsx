import { StatusMessage } from "./ui";

export function DeviceListRefreshNotice({ error, onRefresh }: { error: string; onRefresh: () => Promise<void> }) {
  if (!error) return null;

  return <StatusMessage error>
    <strong>设备列表尚未更新，显示的在线状态可能已过期。</strong>
    <p>{error}</p>
    <button type="button" className="secondary-action" onClick={() => void onRefresh()}>刷新设备</button>
  </StatusMessage>;
}
