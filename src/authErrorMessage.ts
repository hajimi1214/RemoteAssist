import { SignalingHttpError } from "./signaling.ts";
import { friendlyError } from "./ux.ts";
import type { View } from "./ux.ts";

export function authSuccessNotice(destination: View | null): string {
  if (destination === "Remote Assist") {
    return "登录成功。需要别人协助时生成操控码；协助别人时输入对方提供的操控码。";
  }
  if (destination === "My Devices") {
    return "登录成功，选择在线电脑即可直接进入桌面。";
  }
  return "登录成功，可以继续使用 RemoteAssist。";
}

export function authDialogErrorMessage(mode: "signin" | "register", error: unknown): string {
  if (mode === "signin" && error instanceof SignalingHttpError && error.status === 401) {
    return "账号或密码不正确，请检查后重试。";
  }
  if (mode === "register" && error instanceof SignalingHttpError && error.status === 409) {
    return "用户名或邮箱已被使用，请修改后重试，或返回登录。";
  }
  return friendlyError(error);
}

export function authErrorSuggestsServiceSettings(mode: "signin" | "register", error: unknown): boolean {
  if (mode !== "signin") return false;
  if (error instanceof SignalingHttpError) return error.status === 408 || error.status >= 500;
  return error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError");
}
