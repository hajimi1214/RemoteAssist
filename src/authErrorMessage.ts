import { SignalingHttpError } from "./signaling.ts";
import { friendlyError } from "./ux.ts";

export function authDialogErrorMessage(mode: "signin" | "register", error: unknown): string {
  if (mode === "signin" && error instanceof SignalingHttpError && error.status === 401) {
    return "账号或密码不正确，请检查后重试。";
  }
  return friendlyError(error);
}
