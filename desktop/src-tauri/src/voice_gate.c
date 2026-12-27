#include "voice_gate.h"
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

struct MachiyaVoiceQueue {
    atomic_uint_fast64_t state;
    atomic_uint_fast64_t read_frame;
    atomic_uint_fast64_t write_frame;
    size_t capacity_frames;
    float *samples;
    uint64_t *epochs;
};

uint64_t machiya_voice_physical_retry_delay_ms(uint32_t retry_attempt) {
    uint32_t exponent = retry_attempt < 5 ? retry_attempt : 5;
    uint64_t delay = UINT64_C(1000) << exponent;
    return delay < MACHIYA_VOICE_PHYSICAL_BACKOFF_CAP_MS
        ? delay : MACHIYA_VOICE_PHYSICAL_BACKOFF_CAP_MS;
}

MachiyaVoicePhysicalAction machiya_voice_physical_decide(const MachiyaVoicePhysicalState *state) {
    if (state == NULL) return MACHIYA_VOICE_PHYSICAL_IDLE;
    if (state->stop_requested) {
        return state->helper_running && state->chosen_uid_present
            ? MACHIYA_VOICE_PHYSICAL_STOP_WITH_RESTORE
            : MACHIYA_VOICE_PHYSICAL_STOP_WITHOUT_RESTORE;
    }
    if (!state->armed) return MACHIYA_VOICE_PHYSICAL_IDLE;
    if (state->permanent_failure) return MACHIYA_VOICE_PHYSICAL_PERMANENT_FAILURE;
    if (state->helper_running) {
        if (!state->chosen_uid_present) return MACHIYA_VOICE_PHYSICAL_ABANDON_HELPER;
        if (!state->helper_ready
                && state->helper_elapsed_ms >= MACHIYA_VOICE_PHYSICAL_READY_TIMEOUT_MS)
            return MACHIYA_VOICE_PHYSICAL_RECOVER_LIVE;
        return MACHIYA_VOICE_PHYSICAL_RUN;
    }
    if (!state->chosen_uid_present) return MACHIYA_VOICE_PHYSICAL_WAIT_FOR_UID;
    if (!state->permission_granted)
        return state->permission_waiting ? MACHIYA_VOICE_PHYSICAL_WAIT_FOR_PERMISSION
                                         : MACHIYA_VOICE_PHYSICAL_REQUEST_PERMISSION;
    if (state->retry_pending && state->retry_elapsed_ms < state->retry_delay_ms)
        return MACHIYA_VOICE_PHYSICAL_WAIT_FOR_BACKOFF;
    return MACHIYA_VOICE_PHYSICAL_START;
}

void machiya_voice_gate_f32(float *samples, size_t sample_count, bool muted) {
    if (!muted || samples == NULL || sample_count == 0) return;
    memset(samples, 0, sample_count * sizeof(*samples));
}

MachiyaVoiceQueue *machiya_voice_queue_create(size_t capacity_frames) {
    if (capacity_frames == 0) return NULL;
    MachiyaVoiceQueue *queue = calloc(1, sizeof(*queue));
    if (queue == NULL) return NULL;
    queue->samples = calloc(capacity_frames * 2, sizeof(*queue->samples));
    queue->epochs = calloc(capacity_frames, sizeof(*queue->epochs));
    if (queue->samples == NULL || queue->epochs == NULL) {
        free(queue->samples);
        free(queue->epochs);
        free(queue);
        return NULL;
    }
    atomic_init(&queue->state, (1u << 1) | 1u);
    atomic_init(&queue->read_frame, 0);
    atomic_init(&queue->write_frame, 0);
    queue->capacity_frames = capacity_frames;
    return queue;
}

void machiya_voice_queue_destroy(MachiyaVoiceQueue *queue) {
    if (queue == NULL) return;
    free(queue->samples);
    free(queue->epochs);
    free(queue);
}

void machiya_voice_queue_set_muted(MachiyaVoiceQueue *queue, bool muted) {
    if (queue == NULL) return;
    uint64_t state = atomic_load_explicit(&queue->state, memory_order_acquire);
    uint64_t epoch = (state >> 1) + 1;
    atomic_store_explicit(&queue->state, (epoch << 1) | (muted ? 1u : 0u),
        memory_order_release);
}

uint64_t machiya_voice_queue_snapshot(const MachiyaVoiceQueue *queue) {
    if (queue == NULL) return 1;
    return atomic_load_explicit(&queue->state, memory_order_acquire);
}

void machiya_voice_queue_accept(MachiyaVoiceQueue *queue, float *left, float *right,
        size_t frames, uint64_t authorization) {
    if (queue == NULL || left == NULL || frames == 0) return;
    bool muted = (authorization & 1u) != 0;
    if (muted) {
        machiya_voice_gate_f32(left, frames, true);
        if (right != NULL && right != left) machiya_voice_gate_f32(right, frames, true);
        return;
    }

    uint64_t write = atomic_load_explicit(&queue->write_frame, memory_order_relaxed);
    uint64_t read = atomic_load_explicit(&queue->read_frame, memory_order_acquire);
    if (write - read + frames > queue->capacity_frames) return;
    uint64_t epoch = authorization >> 1;
    for (size_t index = 0; index < frames; index++) {
        size_t frame = (size_t)((write + index) % queue->capacity_frames);
        size_t position = frame * 2;
        queue->samples[position] = left[index];
        queue->samples[position + 1] = right != NULL ? right[index] : left[index];
        queue->epochs[frame] = epoch;
    }
    atomic_store_explicit(&queue->write_frame, write + frames, memory_order_release);
}

void machiya_voice_queue_render(MachiyaVoiceQueue *queue, float *left, float *right,
        size_t frames) {
    if (left == NULL || right == NULL || frames == 0) return;
    if (queue == NULL) {
        memset(left, 0, frames * sizeof(*left));
        memset(right, 0, frames * sizeof(*right));
        return;
    }

    uint64_t before = atomic_load_explicit(&queue->state, memory_order_acquire);
    if ((before & 1u) != 0) {
        uint64_t write = atomic_load_explicit(&queue->write_frame, memory_order_acquire);
        atomic_store_explicit(&queue->read_frame, write, memory_order_release);
        memset(left, 0, frames * sizeof(*left));
        memset(right, 0, frames * sizeof(*right));
        return;
    }

    uint64_t read = atomic_load_explicit(&queue->read_frame, memory_order_relaxed);
    uint64_t write = atomic_load_explicit(&queue->write_frame, memory_order_acquire);
    size_t available = write > read ? (size_t)(write - read) : 0;
    size_t count = available < frames ? available : frames;
    uint64_t epoch = before >> 1;
    for (size_t index = 0; index < count; index++) {
        size_t frame = (size_t)((read + index) % queue->capacity_frames);
        size_t position = frame * 2;
        bool current = queue->epochs[frame] == epoch;
        left[index] = current ? queue->samples[position] : 0.0f;
        right[index] = current ? queue->samples[position + 1] : 0.0f;
    }
    if (count < frames) {
        memset(left + count, 0, (frames - count) * sizeof(*left));
        memset(right + count, 0, (frames - count) * sizeof(*right));
    }
    if (count != 0)
        atomic_store_explicit(&queue->read_frame, read + count, memory_order_release);

    uint64_t after = atomic_load_explicit(&queue->state, memory_order_acquire);
    if (after != before) {
        memset(left, 0, frames * sizeof(*left));
        memset(right, 0, frames * sizeof(*right));
    }
}
