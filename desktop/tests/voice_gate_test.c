#include "../src-tauri/src/voice_gate.h"
#include <assert.h>
#include <math.h>
#include <stddef.h>
#include <stdio.h>

static int near(float actual, float expected) {
    return fabsf(actual - expected) < 0.000001f;
}

static void fill(float *buffer, size_t frames, float value) {
    for (size_t index = 0; index < frames; index++) buffer[index] = value + (float)index;
}

int main(void) {
    float open[] = {-0.75f, 0.0f, 0.25f, 1.0f};
    machiya_voice_gate_f32(open, 4, false);
    assert(near(open[0], -0.75f) && near(open[3], 1.0f));
    machiya_voice_gate_f32(open, 4, true);
    for (size_t index = 0; index < 4; index++) assert(open[index] == 0.0f);
    machiya_voice_gate_f32(NULL, 4, true);
    machiya_voice_gate_f32(NULL, 0, false);

    MachiyaVoiceQueue *queue = machiya_voice_queue_create(16);
    assert(queue != NULL);
    float left[4];
    float right[4];
    float output_left[4];
    float output_right[4];

    // Safe default: a new queue is muted until explicitly changed.
    fill(left, 4, 10.0f);
    fill(right, 4, 20.0f);
    uint64_t authorization = machiya_voice_queue_snapshot(queue);
    machiya_voice_queue_accept(queue, left, right, 4, authorization);
    machiya_voice_queue_render(queue, output_left, output_right, 4);
    for (size_t index = 0; index < 4; index++) {
        assert(output_left[index] == 0.0f && output_right[index] == 0.0f);
    }

    // A racing pre-mute chunk authorized under an old epoch cannot reappear
    // after mute followed by unmute.
    machiya_voice_queue_set_muted(queue, false);
    authorization = machiya_voice_queue_snapshot(queue);
    machiya_voice_queue_set_muted(queue, true);
    machiya_voice_queue_set_muted(queue, false);
    fill(left, 4, 30.0f);
    fill(right, 4, 40.0f);
    machiya_voice_queue_accept(queue, left, right, 4, authorization);
    machiya_voice_queue_render(queue, output_left, output_right, 4);
    for (size_t index = 0; index < 4; index++) {
        assert(output_left[index] == 0.0f && output_right[index] == 0.0f);
    }

    // Current, unmuted PCM crosses the queue unchanged; mono duplicates safely.
    authorization = machiya_voice_queue_snapshot(queue);
    fill(left, 4, 50.0f);
    machiya_voice_queue_accept(queue, left, NULL, 4, authorization);
    machiya_voice_queue_render(queue, output_left, output_right, 4);
    for (size_t index = 0; index < 4; index++) {
        assert(near(output_left[index], 50.0f + (float)index));
        assert(near(output_right[index], output_left[index]));
    }

    // A chunk committed before mute is dropped even when mute and unmute occur
    // before the render callback runs.
    authorization = machiya_voice_queue_snapshot(queue);
    fill(left, 4, 60.0f);
    machiya_voice_queue_accept(queue, left, left, 4, authorization);
    machiya_voice_queue_set_muted(queue, true);
    machiya_voice_queue_set_muted(queue, false);
    machiya_voice_queue_render(queue, output_left, output_right, 4);
    for (size_t index = 0; index < 4; index++) {
        assert(output_left[index] == 0.0f && output_right[index] == 0.0f);
    }

    // A muted read drains the queue, so a later unmute cannot replay it.
    authorization = machiya_voice_queue_snapshot(queue);
    fill(left, 4, 65.0f);
    machiya_voice_queue_accept(queue, left, left, 4, authorization);
    machiya_voice_queue_set_muted(queue, true);
    machiya_voice_queue_render(queue, output_left, output_right, 4);
    machiya_voice_queue_set_muted(queue, false);
    machiya_voice_queue_render(queue, output_left, output_right, 4);
    for (size_t index = 0; index < 4; index++) {
        assert(output_left[index] == 0.0f && output_right[index] == 0.0f);
    }

    // A capture chunk that was authorized before a transition but arrived
    // afterward is still invalidated by its generation tag.
    authorization = machiya_voice_queue_snapshot(queue);
    machiya_voice_queue_set_muted(queue, true);
    fill(left, 4, 70.0f);
    machiya_voice_queue_accept(queue, left, left, 4, authorization);
    machiya_voice_queue_render(queue, output_left, output_right, 4);
    for (size_t index = 0; index < 4; index++) {
        assert(output_left[index] == 0.0f && output_right[index] == 0.0f);
    }
    machiya_voice_queue_destroy(queue);

    // Physical recovery remains armed while the exact chosen UID is absent.
    MachiyaVoicePhysicalState physical = {0};
    physical.armed = true;
    assert(machiya_voice_physical_decide(&physical) == MACHIYA_VOICE_PHYSICAL_WAIT_FOR_UID);
    physical.chosen_uid_present = true;
    // The consent dialog can stay open longer than the helper startup timeout.
    assert(machiya_voice_physical_decide(&physical) == MACHIYA_VOICE_PHYSICAL_REQUEST_PERMISSION);
    physical.permission_waiting = true;
    physical.helper_elapsed_ms = MACHIYA_VOICE_PHYSICAL_READY_TIMEOUT_MS + 1;
    assert(machiya_voice_physical_decide(&physical) == MACHIYA_VOICE_PHYSICAL_WAIT_FOR_PERMISSION);
    physical.permission_granted = true;
    assert(machiya_voice_physical_decide(&physical) == MACHIYA_VOICE_PHYSICAL_START);

    // A running helper is accepted until READY times out at exactly 35 seconds.
    physical.helper_running = true;
    physical.helper_elapsed_ms = 0;
    assert(machiya_voice_physical_decide(&physical) == MACHIYA_VOICE_PHYSICAL_RUN);
    physical.helper_elapsed_ms = MACHIYA_VOICE_PHYSICAL_READY_TIMEOUT_MS - 1;
    assert(machiya_voice_physical_decide(&physical) == MACHIYA_VOICE_PHYSICAL_RUN);
    physical.helper_elapsed_ms = MACHIYA_VOICE_PHYSICAL_READY_TIMEOUT_MS;
    assert(machiya_voice_physical_decide(&physical) == MACHIYA_VOICE_PHYSICAL_RECOVER_LIVE);
    physical.helper_ready = true;
    assert(machiya_voice_physical_decide(&physical) == MACHIYA_VOICE_PHYSICAL_RUN);

    // A stale helper is abandoned instead of acting on another or absent mic.
    physical.chosen_uid_present = false;
    assert(machiya_voice_physical_decide(&physical) == MACHIYA_VOICE_PHYSICAL_ABANDON_HELPER);

    // Interruption waits for the deterministic delay, then launches the same UID.
    MachiyaVoicePhysicalState retry = {0};
    retry.armed = true;
    retry.chosen_uid_present = true;
    retry.permission_granted = true;
    retry.retry_pending = true;
    retry.retry_delay_ms = machiya_voice_physical_retry_delay_ms(0);
    retry.retry_elapsed_ms = retry.retry_delay_ms - 1;
    assert(machiya_voice_physical_decide(&retry) == MACHIYA_VOICE_PHYSICAL_WAIT_FOR_BACKOFF);
    retry.retry_elapsed_ms = retry.retry_delay_ms;
    assert(machiya_voice_physical_decide(&retry) == MACHIYA_VOICE_PHYSICAL_START);
    assert(machiya_voice_physical_retry_delay_ms(0) == 1000);
    assert(machiya_voice_physical_retry_delay_ms(1) == 2000);
    assert(machiya_voice_physical_retry_delay_ms(5) == MACHIYA_VOICE_PHYSICAL_BACKOFF_CAP_MS);
    assert(machiya_voice_physical_retry_delay_ms(99) == MACHIYA_VOICE_PHYSICAL_BACKOFF_CAP_MS);

    // Permission wait is stable and permanent failure never schedules a retry.
    retry.permission_granted = false;
    retry.permission_waiting = true;
    retry.retry_pending = false;
    assert(machiya_voice_physical_decide(&retry) == MACHIYA_VOICE_PHYSICAL_WAIT_FOR_PERMISSION);
    retry.permission_waiting = false;
    retry.permanent_failure = true;
    assert(machiya_voice_physical_decide(&retry) == MACHIYA_VOICE_PHYSICAL_PERMANENT_FAILURE);

    // Stop and quit share cancellation; restoration is allowed only for a live owned helper.
    MachiyaVoicePhysicalState stopping = {0};
    stopping.armed = true;
    stopping.stop_requested = true;
    stopping.chosen_uid_present = true;
    stopping.helper_running = true;
    assert(machiya_voice_physical_decide(&stopping) == MACHIYA_VOICE_PHYSICAL_STOP_WITH_RESTORE);
    stopping.chosen_uid_present = false;
    assert(machiya_voice_physical_decide(&stopping) == MACHIYA_VOICE_PHYSICAL_STOP_WITHOUT_RESTORE);
    stopping.chosen_uid_present = true;
    stopping.helper_running = false;
    assert(machiya_voice_physical_decide(&stopping) == MACHIYA_VOICE_PHYSICAL_STOP_WITHOUT_RESTORE);
    stopping.stop_requested = false;
    stopping.armed = false;
    assert(machiya_voice_physical_decide(&stopping) == MACHIYA_VOICE_PHYSICAL_IDLE);
    assert(machiya_voice_physical_decide(NULL) == MACHIYA_VOICE_PHYSICAL_IDLE);

    puts("voice gate: ok");
    return 0;
}
