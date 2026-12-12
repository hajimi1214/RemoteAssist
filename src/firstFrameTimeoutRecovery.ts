export function firstFrameRecoveryActions(connected:boolean,hasVideo:boolean,firstFrameTimedOut:boolean,playbackRetryError:boolean): {retryPlayback:boolean;disconnect:boolean} {
  return {
    retryPlayback:connected&&!hasVideo&&(firstFrameTimedOut||playbackRetryError),
    disconnect:connected&&!hasVideo&&firstFrameTimedOut
  };
}

export function disconnectAfterReleasingInput(onRelease:()=>void,onDisconnect:()=>void): void {
  onRelease();
  onDisconnect();
}
