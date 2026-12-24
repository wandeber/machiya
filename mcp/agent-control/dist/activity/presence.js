// Native shutdown/close is not exposed reliably by every harness. Visibility changes only when the operator explicitly withdraws an inactive conversation.
const activeStates = new Set(["working", "queued"]);
const workStates = new Set(["working", "waiting", "quota", "queued"]);
const inactiveStates = new Set(["completed", "failed", "stopped", "paused"]);
export function activityConversationId(item) {
    return item.agentId ? `control:${item.agentId}` : item.id;
}
export function activityIsActive(item) {
    return activeStates.has(item.state);
}
export function activityHasPendingWork(item) {
    return workStates.has(item.state) || Boolean(item.questionPending || item.voiceActive || item.goalActive ||
        item.tasks?.some(task => task.status === "pending" || task.status === "inProgress"));
}
export function activityIsInactive(item) {
    return inactiveStates.has(item.state);
}
export function activityReturnedWithNewWork(item, withdrawnUpdatedAt, withdrawnWorkRevision) {
    // Prompts and newly active turns must remain visible even within the same clock tick.
    if (activityHasPendingWork(item))
        return true;
    if (item.state === "unknown")
        return false;
    if (item.workRevision !== undefined && withdrawnWorkRevision !== null) {
        return item.workRevision !== withdrawnWorkRevision;
    }
    return item.updatedAt > withdrawnUpdatedAt &&
        (workStates.has(item.state) || item.state === "completed" || item.state === "failed" || item.state === "paused");
}
export class ActivityPresenceError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = "ActivityPresenceError";
    }
}
