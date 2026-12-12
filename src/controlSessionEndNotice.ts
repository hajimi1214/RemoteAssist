export type ControlSessionEndType = "disconnect" | "rejected" | "expired";

export function controlSessionEndNotice(type: ControlSessionEndType, oneTimeCodeSession: boolean): string {
  if (oneTimeCodeSession) {
    const notices: Record<ControlSessionEndType, string> = {
      disconnect: "对方已结束本次远程协助，远程输入已停止。请让对方重新生成操控码，再返回输入新码。",
      rejected: "本次远程协助请求被对方拒绝，远程输入已停止。请确认后让对方重新生成操控码，再返回输入新码。",
      expired: "本次远程协助操控码已到期，远程输入已停止。请让对方重新生成操控码，再返回输入新码。",
    };
    return notices[type];
  }

  const notices: Record<ControlSessionEndType, string> = {
    disconnect: "对方已结束连接，远程输入已停止。请确认对方允许后再手动重新连接。",
    rejected: "连接请求已被对方拒绝，远程输入已停止。请确认对方允许后再手动重新连接。",
    expired: "本次连接授权已到期，远程输入已停止。请确认对方允许后再手动重新连接。",
  };
  return notices[type];
}
