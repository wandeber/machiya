#import "../src-tauri/src/voice-input.m"
#include <assert.h>

// Use a unique preferences suite and a nonexistent device. No run loop, audio
// capture or user permission is needed to exercise the helper's public events.
static void checkRelaunch(NSUserDefaults *preferences) {
    MIVoiceManager *first = [[MIVoiceManager alloc] initWithPreferences:preferences];
    [first selectInput:@{@"id": @"test-microphone", @"name": @"Headset"}];
    MIVoiceManager *manual = [[MIVoiceManager alloc] initWithPreferences:preferences];
    assert([manual.selectedInputUID isEqual:@"test-microphone"]);
    assert([manual.selectedInputName isEqual:@"Headset"]);
    assert(!manual.armed && !manual.resumeOnLaunch);

    [manual armPhysicalResumingOnLaunch:YES];
    assert(![[[MIVoiceManager alloc] initWithPreferences:preferences] resumeOnLaunch]);
    [manual handleHelperLine:@"STATUS|physical|muted=0" generation:manual.generation];
    [manual handleHelperLine:@"READY|physical=1" generation:manual.generation];
    [manual handleHelperLine:@"EVENT|source=application-state|action=mute|application=1" generation:manual.generation];
    assert(manual.muteConfirmed && !manual.muted);
    [manual handleHelperLine:@"STATUS|physical-request|requested=1|muted=0|readback=0" generation:manual.generation];
    assert(!manual.muteConfirmed);
    [manual handleHelperLine:@"STATUS|physical|source=external|muted=1" generation:manual.generation];
    assert(manual.muteConfirmed && manual.muted);
    [manual stopForQuit:YES];
    MIVoiceManager *next = [[MIVoiceManager alloc] initWithPreferences:preferences];
    assert(next.resumeOnLaunch && [next.selectedInputUID isEqual:@"test-microphone"]);
    [next stopForQuit:NO];
    assert(![[[MIVoiceManager alloc] initWithPreferences:preferences] resumeOnLaunch]);

    [next armPhysicalResumingOnLaunch:YES];
    NSUInteger cancelled = next.generation;
    [next stopForQuit:NO];
    [next handleHelperLine:@"READY|physical=1" generation:cancelled];
    assert(!next.armed && next.state == MIVoiceStopped);
    assert(![[[MIVoiceManager alloc] initWithPreferences:preferences] resumeOnLaunch]);

    [preferences setObject:@{@"uid": @7, @"name": @"Headset", @"resume": @YES}
                    forKey:MIPhysicalPreference];
    MIVoiceManager *invalid = [[MIVoiceManager alloc] initWithPreferences:preferences];
    assert(!invalid.selectedInputUID && !invalid.resumeOnLaunch);
}

static void checkHardwareConfirmation(void) {
    __block unsigned reads = 0;
    BOOL actual = NO;
    assert(miPhysicalConfirmMute(YES, &actual, ^MIPhysicalReadResult(BOOL *sample) {
        if (++reads == 1) return MIPhysicalRetryRead;
        *sample = reads > 2;
        return MIPhysicalReadOK;
    }));
    assert(actual);
    assert(!miPhysicalConfirmMute(NO, &actual, ^MIPhysicalReadResult(BOOL *sample) {
        *sample = YES;
        return MIPhysicalReadOK;
    }));
    assert(!miPhysicalConfirmMute(NO, &actual, ^MIPhysicalReadResult(BOOL *sample) {
        *sample = NO;
        return MIPhysicalLostDevice;
    }));
}

int main(void) {
    @autoreleasepool {
        NSString *suite = [@"com.wandeber.machiya.voice-tests." stringByAppendingString:NSUUID.UUID.UUIDString];
        NSUserDefaults *preferences = [[NSUserDefaults alloc] initWithSuiteName:suite];
        checkRelaunch(preferences);
        [preferences removePersistentDomainForName:suite];
        checkHardwareConfirmation();
        puts("voice input: ok");
    }
    return 0;
}
