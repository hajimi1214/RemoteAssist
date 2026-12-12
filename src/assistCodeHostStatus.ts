export function codeAssistHostRecoveryNotice(controllerName: string): string | null {
  if (!controllerName) return null;
  return "操控码已被使用。若协助者未能成功进入桌面，请点击“结束本次远程协助”后重新生成操控码；旧码不能重复使用。";
}
