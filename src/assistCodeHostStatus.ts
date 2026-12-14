export function codeAssistHostRecoveryNotice(controllerName: string): string | null {
  if (!controllerName) return null;

  if (controllerName === "协助者正在连接" || controllerName === "协助者连接暂时中断，正在恢复") {
    return null;
  }

  if (controllerName === "协助者已连接，本码已使用") {
    return "协助者已连接，可以继续本次协助。操控码已使用，不能再次使用。";
  }

  return "操控码已被使用。若协助者未能成功进入桌面，请点击“结束本次远程协助”后重新生成操控码；旧码不能重复使用。";
}
