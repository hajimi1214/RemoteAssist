import { POINTER_RATE_LIMIT_RECOVERY_MS } from "./transportTiming.ts";

export type InputNoticeReason = "limited" | "rejected" | "paused" | "host_paused";
export type InputNoticeUpdate = string | ((current: string) => string);

export const INPUT_RATE_LIMIT_NOTICE = "输入频率较高，已降低鼠标发送频率并合并移动；稳定后将自动恢复。";
export const INPUT_REJECTED_NOTICE = "部分输入未送达电脑，请查看连接状态。";
export const INPUT_PAUSED_NOTICE = "连接正在恢复，远程输入暂时暂停；恢复后再继续操作，请勿重复点击。";
export const INPUT_HOST_PAUSED_NOTICE = "主机已暂停远程输入；画面仍可观看，等待主机手动恢复。";
export const INPUT_RELEASED_AFTER_DISCONNECT_NOTICE = "连接已结束，远程输入已释放。需要继续时请手动重新连接；不会自动重连。";

export function shouldAnnounceInputReleaseNotice(sessionId: string | null, announcedSessionId: string | null, reason: string): boolean {
  return sessionId !== null && reason !== "Closed" && sessionId !== announcedSessionId;
}

export class InputNoticeLifetime {
  private timer?: ReturnType<typeof setTimeout>;
  private timerGeneration = 0;

  constructor(
    private readonly updateNotice: (update: InputNoticeUpdate) => void,
    private readonly schedule: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout> = (callback, delayMs) => setTimeout(callback, delayMs),
    private readonly cancel: (timer: ReturnType<typeof setTimeout>) => void = timer => clearTimeout(timer),
  ) {}

  report(reason: InputNoticeReason): void {
    this.cancelTimer();
    if (reason === "rejected") {
      this.updateNotice(INPUT_REJECTED_NOTICE);
      return;
    }
    if (reason === "paused") {
      this.updateNotice(INPUT_PAUSED_NOTICE);
      return;
    }
    if (reason === "host_paused") {
      this.updateNotice(INPUT_HOST_PAUSED_NOTICE);
      return;
    }
    this.updateNotice(INPUT_RATE_LIMIT_NOTICE);
    const generation = ++this.timerGeneration;
    this.timer = this.schedule(() => {
      if (generation !== this.timerGeneration) return;
      this.timer = undefined;
      this.updateNotice(current => current === INPUT_RATE_LIMIT_NOTICE ? "" : current);
    }, POINTER_RATE_LIMIT_RECOVERY_MS);
  }

  clear(): void {
    this.cancelTimer();
    this.updateNotice("");
  }

  private cancelTimer(): void {
    this.timerGeneration++;
    if (this.timer !== undefined) this.cancel(this.timer);
    this.timer = undefined;
  }
}
