import { SignalingHttpError } from "./signaling.ts";
import { friendlyError } from "./ux.ts";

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
