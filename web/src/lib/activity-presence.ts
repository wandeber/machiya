import type { ActivityItem } from "./activity";

export function activityDismissAction(item: ActivityItem): { enabled: boolean; label: string; description: string } {
  if (item.withdrawnAt) {
    return { enabled: false, label: "Dismissed from office", description: "New work will show this conversation again; its history remains available." };
  }
  if (item.state === "working" || item.state === "queued") {
    return { enabled: false, label: "Interrupt first", description: "Active work must finish or be interrupted before this conversation can leave the office." };
  }
  if (item.state === "waiting" || item.state === "quota" || item.questionPending || item.voiceActive || item.goalActive || item.tasks?.some(task => task.status === "pending" || task.status === "inProgress")) {
    return { enabled: false, label: "Resolve pending work first", description: "This conversation still has pending input, voice activity, a goal, or unfinished tasks." };
  }
  if (!["completed", "failed", "stopped", "paused"].includes(item.state)) {
    return { enabled: false, label: "Wait for a settled state", description: "The conversation must be known to be inactive before it can leave the office." };
  }
  return { enabled: true, label: "Dismiss from office", description: "Hide this conversation from the active office. Its history and results remain available." };
}
