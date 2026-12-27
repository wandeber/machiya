#ifndef MACHIYA_VOICE_GATE_H
#define MACHIYA_VOICE_GATE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct MachiyaVoiceQueue MachiyaVoiceQueue;

#define MACHIYA_VOICE_PHYSICAL_READY_TIMEOUT_MS UINT64_C(35000)
#define MACHIYA_VOICE_PHYSICAL_BACKOFF_CAP_MS UINT64_C(30000)

typedef enum MachiyaVoicePhysicalAction {
    MACHIYA_VOICE_PHYSICAL_IDLE = 0,
    MACHIYA_VOICE_PHYSICAL_WAIT_FOR_UID,
    MACHIYA_VOICE_PHYSICAL_REQUEST_PERMISSION,
    MACHIYA_VOICE_PHYSICAL_WAIT_FOR_PERMISSION,
    MACHIYA_VOICE_PHYSICAL_WAIT_FOR_BACKOFF,
    MACHIYA_VOICE_PHYSICAL_START,
    MACHIYA_VOICE_PHYSICAL_RUN,
    MACHIYA_VOICE_PHYSICAL_RECOVER_LIVE,
    MACHIYA_VOICE_PHYSICAL_ABANDON_HELPER,
    MACHIYA_VOICE_PHYSICAL_STOP_WITH_RESTORE,
    MACHIYA_VOICE_PHYSICAL_STOP_WITHOUT_RESTORE,
    MACHIYA_VOICE_PHYSICAL_PERMANENT_FAILURE
} MachiyaVoicePhysicalAction;

typedef struct MachiyaVoicePhysicalState {
    bool armed;
    bool stop_requested;
    bool chosen_uid_present;
    bool helper_running;
    bool helper_ready;
    bool permission_granted;
    bool permission_waiting;
    bool permanent_failure;
    bool retry_pending;
    uint64_t helper_elapsed_ms;
    uint64_t retry_elapsed_ms;
    uint64_t retry_delay_ms;
} MachiyaVoicePhysicalState;

uint64_t machiya_voice_physical_retry_delay_ms(uint32_t retry_attempt);
MachiyaVoicePhysicalAction machiya_voice_physical_decide(const MachiyaVoicePhysicalState *state);

void machiya_voice_gate_f32(float *samples, size_t sample_count, bool muted);

MachiyaVoiceQueue *machiya_voice_queue_create(size_t capacity_frames);
void machiya_voice_queue_destroy(MachiyaVoiceQueue *queue);
void machiya_voice_queue_set_muted(MachiyaVoiceQueue *queue, bool muted);
uint64_t machiya_voice_queue_snapshot(const MachiyaVoiceQueue *queue);
void machiya_voice_queue_accept(MachiyaVoiceQueue *queue, float *left, float *right,
    size_t frames, uint64_t authorization);
void machiya_voice_queue_render(MachiyaVoiceQueue *queue, float *left, float *right,
    size_t frames);

#endif
