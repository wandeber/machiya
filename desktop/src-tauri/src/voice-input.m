#import <AppKit/AppKit.h>
#import <AVFoundation/AVFoundation.h>
#import <CoreAudio/CoreAudio.h>
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>
#import <Foundation/Foundation.h>
#import <stdatomic.h>
#import <stdio.h>
#import <string.h>
#import <unistd.h>
#import "voice_gate.h"

static NSString *const MIHelperMode = @"MACHIYA_VOICE_HELPER";
static NSString *const MIVoiceInputDeviceEnvironment = @"MACHIYA_VOICE_INPUT_DEVICE_UID";
static NSString *const MIVoiceOutputDeviceEnvironment = @"MACHIYA_VOICE_OUTPUT_DEVICE_UID";
static NSString *const MIInputName = @"Machiya Voice Input";
static NSString *const MIInputUID = @"com.wandeber.machiya.voice-input";
static const BOOL MIEnableVirtualInput = NO;

static NSString *fourCC(OSStatus status) {
    char value[5] = {(char)((status >> 24) & 0xff), (char)((status >> 16) & 0xff),
        (char)((status >> 8) & 0xff), (char)(status & 0xff), 0};
    return [NSString stringWithFormat:@"%s (%d)", value, (int)status];
}

static OSStatus currentDevice(AudioUnit unit, AudioDeviceID device) {
    OSStatus status = AudioUnitSetProperty(unit, kAudioOutputUnitProperty_CurrentDevice,
        kAudioUnitScope_Global, 0, &device, sizeof(device));
    if (status != noErr) return status;
    AudioDeviceID actual = kAudioObjectUnknown;
    UInt32 size = sizeof(actual);
    status = AudioUnitGetProperty(unit, kAudioOutputUnitProperty_CurrentDevice,
        kAudioUnitScope_Global, 0, &actual, &size);
    if (status != noErr) return status;
    return actual == device ? noErr : kAudioHardwareBadDeviceError;
}

static AudioDeviceID deviceForUID(NSString *uid) {
    AudioObjectPropertyAddress address = {
        kAudioHardwarePropertyTranslateUIDToDevice,
        kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain
    };
    CFStringRef value = (__bridge CFStringRef)uid;
    AudioDeviceID device = kAudioObjectUnknown;
    UInt32 size = sizeof(device);
    OSStatus status = AudioObjectGetPropertyData(kAudioObjectSystemObject, &address,
        sizeof(value), &value, &size, &device);
    return status == noErr ? device : kAudioObjectUnknown;
}

static NSString *deviceName(AudioDeviceID device) {
    AudioObjectPropertyAddress address = {
        kAudioObjectPropertyName, kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    CFStringRef value = NULL;
    UInt32 size = sizeof(value);
    if (AudioObjectGetPropertyData(device, &address, 0, NULL, &size, &value) != noErr || !value)
        return nil;
    return CFBridgingRelease(value);
}

static BOOL isDeviceAlive(AudioDeviceID device) {
    AudioObjectPropertyAddress address = {
        kAudioDevicePropertyDeviceIsAlive, kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    UInt32 alive = 0;
    UInt32 size = sizeof(alive);
    return AudioObjectGetPropertyData(device, &address, 0, NULL, &size, &alive) == noErr && alive;
}

static UInt32 streamChannels(AudioDeviceID device, AudioObjectPropertyScope scope) {
    AudioObjectPropertyAddress address = {
        kAudioDevicePropertyStreamConfiguration, scope,
        kAudioObjectPropertyElementMain
    };
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(device, &address, 0, NULL, &size) != noErr || size == 0)
        return 0;
    NSMutableData *data = [NSMutableData dataWithLength:size];
    if (AudioObjectGetPropertyData(device, &address, 0, NULL, &size, data.mutableBytes) != noErr)
        return 0;
    AudioBufferList *list = data.mutableBytes;
    UInt32 channels = 0;
    for (UInt32 index = 0; index < list->mNumberBuffers; index++)
        channels += list->mBuffers[index].mNumberChannels;
    return channels;
}

static BOOL isBluetooth(AudioDeviceID device) {
    AudioObjectPropertyAddress address = {
        kAudioDevicePropertyTransportType, kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    UInt32 transport = 0;
    UInt32 size = sizeof(transport);
    if (AudioObjectGetPropertyData(device, &address, 0, NULL, &size, &transport) != noErr)
        return NO;
    return transport == kAudioDeviceTransportTypeBluetooth
        || transport == kAudioDeviceTransportTypeBluetoothLE;
}

static NSArray<NSDictionary<NSString *, NSString *> *> *eligibleBluetoothDevices(BOOL forInput) {
    AudioObjectPropertyAddress address = {
        kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &address, 0, NULL, &size) != noErr)
        return @[];
    NSMutableData *data = [NSMutableData dataWithLength:size];
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &address, 0, NULL, &size,
            data.mutableBytes) != noErr)
        return @[];
    NSMutableArray *result = [NSMutableArray array];
    AudioDeviceID *devices = data.mutableBytes;
    AudioObjectPropertyScope scope = forInput ? kAudioDevicePropertyScopeInput : kAudioDevicePropertyScopeOutput;
    for (NSUInteger index = 0; index < size / sizeof(*devices); index++) {
        AudioDeviceID device = devices[index];
        NSString *name = deviceName(device);
        if (!name.length || !isBluetooth(device) || streamChannels(device, scope) == 0)
            continue;
        AudioObjectPropertyAddress uidAddress = {
            kAudioDevicePropertyDeviceUID, kAudioObjectPropertyScopeGlobal,
            kAudioObjectPropertyElementMain
        };
        CFStringRef uid = NULL;
        UInt32 uidSize = sizeof(uid);
        if (AudioObjectGetPropertyData(device, &uidAddress, 0, NULL, &uidSize, &uid) != noErr || !uid)
            continue;
        NSString *identifier = CFBridgingRelease(uid);
        [result addObject:@{@"id":identifier, @"name":name}];
    }
    return result;
}

static BOOL validBluetoothDevice(AudioDeviceID device, AudioObjectPropertyScope scope) {
    return device != kAudioObjectUnknown && isDeviceAlive(device) && isBluetooth(device)
        && streamChannels(device, scope) > 0;
}

static double nominalSampleRate(AudioDeviceID device) {
    AudioObjectPropertyAddress address = {
        kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    Float64 rate = 0;
    UInt32 size = sizeof(rate);
    return AudioObjectGetPropertyData(device, &address, 0, NULL, &size, &rate) == noErr ? rate : 0;
}

static BOOL cfArrayContainsString(CFArrayRef array, NSString *expected) {
    CFStringRef value = (__bridge CFStringRef)expected;
    for (CFIndex index = 0; index < CFArrayGetCount(array); index++) {
        if (CFStringCompare((CFStringRef)CFArrayGetValueAtIndex(array, index), value, 0) == kCFCompareEqualTo)
            return YES;
    }
    return NO;
}

static BOOL systemTapListContains(AudioObjectID expected) {
    if (expected == kAudioObjectUnknown) return NO;
    AudioObjectPropertyAddress address = {
        kAudioHardwarePropertyTapList, kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &address, 0, NULL, &size) != noErr
            || size < sizeof(AudioObjectID) || size % sizeof(AudioObjectID) != 0)
        return NO;
    NSMutableData *data = [NSMutableData dataWithLength:size];
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &address, 0, NULL, &size,
            data.mutableBytes) != noErr || size % sizeof(AudioObjectID) != 0)
        return NO;
    const AudioObjectID *taps = data.bytes;
    NSUInteger count = size / sizeof(AudioObjectID);
    for (NSUInteger index = 0; index < count; index++)
        if (taps[index] == expected) return YES;
    return NO;
}

static BOOL aggregateHasActiveSubTap(AudioDeviceID aggregate) {
    if (aggregate == kAudioObjectUnknown) return NO;
    AudioObjectPropertyAddress address = {
        kAudioAggregateDevicePropertySubTapList, kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(aggregate, &address, 0, NULL, &size) != noErr
            || size != sizeof(AudioObjectID))
        return NO;
    AudioObjectID subTap = kAudioObjectUnknown;
    if (AudioObjectGetPropertyData(aggregate, &address, 0, NULL, &size, &subTap) != noErr
            || size != sizeof(AudioObjectID))
        return NO;
    return subTap != kAudioObjectUnknown;
}

static void emitLine(NSString *line) {
    NSData *data = [[line stringByAppendingString:@"\n"] dataUsingEncoding:NSUTF8StringEncoding];
    fwrite(data.bytes, 1, data.length, stdout);
    fflush(stdout);
}

@interface MIVoiceHelper : NSObject {
@public
    atomic_bool finishedFlag;
    atomic_bool topologyCheckScheduled;
    atomic_bool audioActive;
    atomic_uint_fast64_t topologyState;
    atomic_int manualMuteExpectation;
}
@property(nonatomic) AVAudioEngine *captureEngine;
@property(nonatomic) AVAudioEngine *renderEngine;
@property(nonatomic) AVAudioSourceNode *sourceNode;
@property(nonatomic) AVAudioMixerNode *mixerNode;
@property(nonatomic, copy) NSString *inputUID;
@property(nonatomic, copy) NSString *outputUID;
@property(nonatomic) AudioDeviceID inputDevice;
@property(nonatomic) AudioDeviceID outputDevice;
@property(nonatomic) double preparedInputRate;
@property(nonatomic) double preparedOutputRate;
@property(nonatomic) UInt32 preparedInputChannels;
@property(nonatomic) UInt32 preparedOutputChannels;
@property(nonatomic) BOOL listenerInstalled;
@property(nonatomic, assign) MachiyaVoiceQueue *queue;
@property(nonatomic) AudioDeviceID aggregate;
@property(nonatomic) AudioObjectID tap;
@property(nonatomic) dispatch_queue_t logQueue;
@property(nonatomic, copy) NSArray<id<NSObject>> *engineObservers;
@property(nonatomic, strong) id<NSObject> muteStateObserver;
@end

static void invalidateTopology(MIVoiceHelper *helper) {
    uint64_t current = atomic_load_explicit(&helper->topologyState, memory_order_acquire);
    uint64_t next = ((current >> 1) + 1) << 1;
    while (!atomic_compare_exchange_weak_explicit(&helper->topologyState, &current, next,
            memory_order_acq_rel, memory_order_acquire)) {
        next = ((current >> 1) + 1) << 1;
    }
}

static uint64_t topologyGeneration(const MIVoiceHelper *helper) {
    return atomic_load_explicit(&helper->topologyState, memory_order_acquire) >> 1;
}

static BOOL tryAllowTopology(MIVoiceHelper *helper, uint64_t generation) {
    uint64_t current = atomic_load_explicit(&helper->topologyState, memory_order_acquire);
    if ((current >> 1) != generation || (current & 1u) != 0) return NO;
    return atomic_compare_exchange_strong_explicit(&helper->topologyState, &current,
        current | 1u, memory_order_acq_rel, memory_order_acquire);
}

static OSStatus addVoiceListener(AudioObjectID object, AudioObjectPropertySelector selector,
    AudioObjectPropertyScope scope, MIVoiceHelper *helper);
static OSStatus removeVoiceListener(AudioObjectID object, AudioObjectPropertySelector selector,
    AudioObjectPropertyScope scope, MIVoiceHelper *helper);

@interface MIVoiceHelper ()
- (void)scheduleTopologyCheck;
- (void)checkTopology;
- (void)reconfigureForTopologyChange;
- (BOOL)synchronizeSystemMute:(BOOL)muted expectation:(int)expectation error:(NSError **)error;
- (BOOL)startEnginePair:(NSError **)error;
- (AVAudioEngine *)startInputStabilizer:(NSError **)error;
- (BOOL)failEngineStartWithError:(NSError **)error code:(NSInteger)code message:(NSString *)message;
- (void)destroyPublishedInput;
- (BOOL)publishedTapIsActive;
@end

@implementation MIVoiceHelper

- (void)applyMuted:(BOOL)muted {
    machiya_voice_queue_set_muted(_queue, muted);
}

- (void)removeEngineObservers {
    if (!_engineObservers.count) return;
    for (id<NSObject> observer in _engineObservers)
        [[NSNotificationCenter defaultCenter] removeObserver:observer];
    _engineObservers = @[];
}

- (BOOL)configureAudio:(NSError **)error {
    if (!validBluetoothDevice(_inputDevice, kAudioDevicePropertyScopeInput)
            || !validBluetoothDevice(_outputDevice, kAudioDevicePropertyScopeOutput)) {
        if (error) *error = [NSError errorWithDomain:@"MachiyaVoice" code:1 userInfo:@{NSLocalizedDescriptionKey:@"The selected Bluetooth microphone or carrier output is unavailable or has no stream."}];
        return NO;
    }

    [self removeEngineObservers];
    MachiyaVoiceQueue *engineQueue = _queue;
    @try {
        _captureEngine = [[AVAudioEngine alloc] init];
        OSStatus inputStatus = currentDevice(_captureEngine.inputNode.audioUnit, _inputDevice);
        if (inputStatus != noErr)
            @throw [NSException exceptionWithName:@"MachiyaVoice" reason:[NSString stringWithFormat:@"Could not select the explicit Bluetooth microphone: %@", fourCC(inputStatus)] userInfo:nil];
        AVAudioFormat *hardwareInput = [_captureEngine.inputNode outputFormatForBus:0];
        if (hardwareInput.sampleRate <= 0 || hardwareInput.channelCount == 0)
            @throw [NSException exceptionWithName:@"MachiyaVoice" reason:@"The selected Bluetooth microphone exposed no usable input format." userInfo:nil];
        AVAudioFormat *tapFormat = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:hardwareInput.sampleRate channels:hardwareInput.channelCount];

        __weak MIVoiceHelper *weakSelf = self;
        [_captureEngine.inputNode installTapOnBus:0 bufferSize:1024 format:tapFormat block:^(AVAudioPCMBuffer *buffer, AVAudioTime *when) {
            (void)when;
            MIVoiceHelper *strongSelf = weakSelf;
            if (!strongSelf || !buffer.floatChannelData) return;
            AVAudioFrameCount frames = buffer.frameLength;
            float *left = buffer.floatChannelData[0];
            float *right = buffer.format.channelCount > 1 ? buffer.floatChannelData[1] : left;
            uint64_t authorization = machiya_voice_queue_snapshot(engineQueue);
            machiya_voice_queue_accept(engineQueue, left, right, frames, authorization);
        }];
        [_captureEngine prepare];

        _renderEngine = [[AVAudioEngine alloc] init];
        OSStatus outputStatus = currentDevice(_renderEngine.outputNode.audioUnit, _outputDevice);
        if (outputStatus != noErr)
            @throw [NSException exceptionWithName:@"MachiyaVoice" reason:[NSString stringWithFormat:@"Could not select the explicit Bluetooth carrier output: %@", fourCC(outputStatus)] userInfo:nil];
        AVAudioFormat *hardwareOutput = [_renderEngine.outputNode inputFormatForBus:0];
        if (hardwareOutput.sampleRate <= 0 || hardwareOutput.channelCount == 0)
            @throw [NSException exceptionWithName:@"MachiyaVoice" reason:@"The selected Bluetooth output exposed no usable output format." userInfo:nil];
        AVAudioFormat *sourceFormat = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:hardwareInput.sampleRate channels:2];
        AVAudioFormat *deviceOutputFormat = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:hardwareOutput.sampleRate channels:hardwareOutput.channelCount];
        _sourceNode = [[AVAudioSourceNode alloc] initWithFormat:sourceFormat renderBlock:^OSStatus(BOOL *isSilence, const AudioTimeStamp *time, AVAudioFrameCount frames, AudioBufferList *output) {
            (void)time;
            MIVoiceHelper *strongSelf = weakSelf;
            *isSilence = NO;
            if (!strongSelf || output->mNumberBuffers < 2) return noErr;
            float *left = output->mBuffers[0].mData;
            float *right = output->mBuffers[1].mData;
            if ((atomic_load_explicit(&strongSelf->topologyState, memory_order_acquire) & 1u) == 0) {
                memset(left, 0, frames * sizeof(float));
                memset(right, 0, frames * sizeof(float));
            } else {
                machiya_voice_queue_render(engineQueue, left, right, frames);
            }
            return noErr;
        }];
        _mixerNode = [[AVAudioMixerNode alloc] init];
        [_renderEngine attachNode:_sourceNode];
        [_renderEngine attachNode:_mixerNode];
        [_renderEngine connect:_sourceNode to:_mixerNode format:sourceFormat];
        [_renderEngine connect:_mixerNode to:_renderEngine.outputNode format:deviceOutputFormat];
        [_renderEngine prepare];

        __weak MIVoiceHelper *observerHelper = self;
        NSNotificationCenter *center = [NSNotificationCenter defaultCenter];
        id captureObserver = [center addObserverForName:AVAudioEngineConfigurationChangeNotification object:_captureEngine queue:nil usingBlock:^(__unused NSNotification *notification) {
            [observerHelper scheduleTopologyCheck];
        }];
        id renderObserver = [center addObserverForName:AVAudioEngineConfigurationChangeNotification object:_renderEngine queue:nil usingBlock:^(__unused NSNotification *notification) {
            [observerHelper scheduleTopologyCheck];
        }];
        _engineObservers = @[captureObserver, renderObserver];

        _preparedInputRate = hardwareInput.sampleRate;
        _preparedInputChannels = (UInt32)hardwareInput.channelCount;
        _preparedOutputRate = hardwareOutput.sampleRate;
        _preparedOutputChannels = (UInt32)hardwareOutput.channelCount;
        return YES;
    } @catch (NSException *exception) {
        if (error) *error = [NSError errorWithDomain:@"MachiyaVoice" code:3 userInfo:@{NSLocalizedDescriptionKey:exception.reason ?: @"Bluetooth audio setup failed."}];
        return NO;
    }
}

- (BOOL)registerListeners {
    OSStatus status = noErr;
    status = addVoiceListener(_inputDevice, kAudioDevicePropertyDeviceIsAlive, kAudioObjectPropertyScopeGlobal, self);
    if (status == noErr) status = addVoiceListener(_inputDevice, kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, self);
    if (status == noErr) status = addVoiceListener(_inputDevice, kAudioDevicePropertyStreamConfiguration, kAudioDevicePropertyScopeInput, self);
    if (_outputDevice == _inputDevice) {
        if (status == noErr) status = addVoiceListener(_outputDevice, kAudioDevicePropertyStreamConfiguration, kAudioDevicePropertyScopeOutput, self);
    } else {
        if (status == noErr) status = addVoiceListener(_outputDevice, kAudioDevicePropertyDeviceIsAlive, kAudioObjectPropertyScopeGlobal, self);
        if (status == noErr) status = addVoiceListener(_outputDevice, kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, self);
        if (status == noErr) status = addVoiceListener(_outputDevice, kAudioDevicePropertyStreamConfiguration, kAudioObjectPropertyScopeOutput, self);
    }
    if (status == noErr)
        status = addVoiceListener(kAudioObjectSystemObject, kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal, self);
    if (status == noErr)
        status = addVoiceListener(kAudioObjectSystemObject, kAudioHardwarePropertyTapList, kAudioObjectPropertyScopeGlobal, self);
    _listenerInstalled = YES;
    if (status != noErr) [self unregisterListeners];
    return status == noErr;
}

- (void)unregisterListeners {
    if (!_listenerInstalled) return;
    removeVoiceListener(_inputDevice, kAudioDevicePropertyDeviceIsAlive, kAudioObjectPropertyScopeGlobal, self);
    removeVoiceListener(_inputDevice, kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, self);
    removeVoiceListener(_inputDevice, kAudioDevicePropertyStreamConfiguration, kAudioDevicePropertyScopeInput, self);
    if (_outputDevice == _inputDevice) {
        removeVoiceListener(_outputDevice, kAudioDevicePropertyStreamConfiguration, kAudioObjectPropertyScopeOutput, self);
    } else {
        removeVoiceListener(_outputDevice, kAudioDevicePropertyDeviceIsAlive, kAudioObjectPropertyScopeGlobal, self);
        removeVoiceListener(_outputDevice, kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, self);
        removeVoiceListener(_outputDevice, kAudioDevicePropertyStreamConfiguration, kAudioObjectPropertyScopeOutput, self);
    }
    removeVoiceListener(kAudioObjectSystemObject, kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal, self);
    removeVoiceListener(kAudioObjectSystemObject, kAudioHardwarePropertyTapList, kAudioObjectPropertyScopeGlobal, self);
    _listenerInstalled = NO;
}

- (BOOL)prepareAudio:(NSError **)error {
    _inputUID = [[NSProcessInfo processInfo].environment objectForKey:MIVoiceInputDeviceEnvironment];
    _outputUID = [[NSProcessInfo processInfo].environment objectForKey:MIVoiceOutputDeviceEnvironment];
    _inputDevice = deviceForUID(_inputUID);
    _outputDevice = deviceForUID(_outputUID);
    _queue = machiya_voice_queue_create(192000);
    if (_queue == NULL) {
        if (error) *error = [NSError errorWithDomain:@"MachiyaVoice" code:4 userInfo:@{NSLocalizedDescriptionKey:@"Could not allocate the bounded audio queue."}];
        return NO;
    }
    machiya_voice_queue_set_muted(_queue, true);
    atomic_init(&finishedFlag, false);
    atomic_init(&topologyCheckScheduled, false);
    atomic_init(&audioActive, false);
    atomic_init(&topologyState, 0);
    atomic_init(&manualMuteExpectation, -1);
    _logQueue = dispatch_queue_create("com.wandeber.machiya.voice-log", DISPATCH_QUEUE_SERIAL);

    NSError *handlerError = nil;
    BOOL handlerInstalled = [[AVAudioApplication sharedInstance]
        setInputMuteStateChangeHandler:^BOOL(BOOL inputShouldBeMuted) {
            int expected = atomic_load_explicit(&manualMuteExpectation, memory_order_acquire);
            BOOL local = expected >= 0 && inputShouldBeMuted == (expected != 0);
            if (expected >= 0) atomic_store_explicit(&manualMuteExpectation, -1, memory_order_release);
            [self applyMuted:inputShouldBeMuted];
            dispatch_queue_t queue = self.logQueue;
            dispatch_async(queue, ^{
                NSString *source = local ? (expected == 2 ? @"local-start" : @"local-manual") : @"system-request";
                emitLine([NSString stringWithFormat:@"EVENT|source=%@|action=%@|muted=%d",
                    source, inputShouldBeMuted ? @"mute" : @"unmute", inputShouldBeMuted ? 1 : 0]);
            });
            return YES;
        } error:&handlerError];
    if (!handlerInstalled) {
        NSString *message = handlerError.localizedDescription ?: @"macOS rejected the system mute handler.";
        if (error) *error = [NSError errorWithDomain:@"MachiyaVoice" code:2 userInfo:@{NSLocalizedDescriptionKey:message}];
        return NO;
    }
    self.muteStateObserver = [[NSNotificationCenter defaultCenter]
        addObserverForName:AVAudioApplicationInputMuteStateChangeNotification
                    object:[AVAudioApplication sharedInstance]
                     queue:nil
                usingBlock:^(NSNotification *notification) {
                    BOOL muted = [notification.userInfo[AVAudioApplicationMuteStateKey] boolValue];
                    dispatch_async(self.logQueue, ^{
                        emitLine([NSString stringWithFormat:@"EVENT|source=system-confirmation|action=%@|muted=%d",
                            muted ? @"mute" : @"unmute", muted ? 1 : 0]);
                    });
                }];
    if (![self configureAudio:error]) return NO;
    if (![self registerListeners]) {
        if (error) *error = [NSError errorWithDomain:@"MachiyaVoice" code:5 userInfo:@{NSLocalizedDescriptionKey:@"Could not observe the selected Bluetooth audio devices."}];
        return NO;
    }
    return YES;
}

- (void)destroyPublishedInput {
    if (_aggregate != kAudioObjectUnknown) {
        AudioDeviceStop(_aggregate, NULL);
        AudioHardwareDestroyAggregateDevice(_aggregate);
        _aggregate = kAudioObjectUnknown;
    }
    if (_tap != kAudioObjectUnknown) {
        if (@available(macOS 14.2, *)) AudioHardwareDestroyProcessTap(_tap);
        _tap = kAudioObjectUnknown;
    }
}

- (void)installPublishedInput {
    if (@available(macOS 14.2, *)) {
        pid_t pid = getpid();
        AudioObjectPropertyAddress translation = {
            kAudioHardwarePropertyTranslatePIDToProcessObject,
            kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain
        };
        AudioObjectID process = kAudioObjectUnknown;
        UInt32 processSize = sizeof(process);
        OSStatus status = AudioObjectGetPropertyData(kAudioObjectSystemObject, &translation,
            sizeof(pid), &pid, &processSize, &process);
        if (status != noErr || process == kAudioObjectUnknown)
            @throw [NSException exceptionWithName:@"MachiyaVoice" reason:[NSString stringWithFormat:@"macOS could not address the voice helper (%@).", fourCC(status)] userInfo:nil];

        CATapDescription *description = [[CATapDescription alloc] initStereoMixdownOfProcesses:@[@(process)]];
        description.name = @"Machiya Voice Gate";
        description.UUID = [NSUUID UUID];
        description.privateTap = NO;
        description.muteBehavior = CATapMuted;
        AudioObjectID tap = kAudioObjectUnknown;
        status = AudioHardwareCreateProcessTap(description, &tap);
        if (status != noErr || tap == kAudioObjectUnknown)
            @throw [NSException exceptionWithName:@"MachiyaVoice" reason:[NSString stringWithFormat:@"macOS refused the muted process tap (%@).", fourCC(status)] userInfo:nil];
        _tap = tap;

        NSDictionary *tapDescription = @{@"uid": description.UUID.UUIDString, @"drift": @NO};
        NSDictionary *aggregateDescription = @{
            @"name": MIInputName,
            @"uid": MIInputUID,
            @"private": @NO,
            @"stacked": @NO,
            @"taps": @[tapDescription]
        };
        AudioDeviceID aggregate = kAudioObjectUnknown;
        status = AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)aggregateDescription, &aggregate);
        if (status != noErr || aggregate == kAudioObjectUnknown)
            @throw [NSException exceptionWithName:@"MachiyaVoice" reason:[NSString stringWithFormat:@"macOS refused the published voice input (%@).", fourCC(status)] userInfo:nil];
        _aggregate = aggregate;
        status = AudioDeviceStart(_aggregate, NULL);
        if (status != noErr)
            @throw [NSException exceptionWithName:@"MachiyaVoice" reason:[NSString stringWithFormat:@"macOS could not activate the muted tap (%@).", fourCC(status)] userInfo:nil];

        if (deviceForUID(MIInputUID) != _aggregate || streamChannels(_aggregate, kAudioDevicePropertyScopeInput) == 0)
            @throw [NSException exceptionWithName:@"MachiyaVoice" reason:@"The public Machiya Voice Input did not appear with an input stream." userInfo:nil];

        AudioObjectPropertyAddress tapListAddress = {
            kAudioAggregateDevicePropertyTapList, kAudioObjectPropertyScopeGlobal,
            kAudioObjectPropertyElementMain
        };
        CFArrayRef tapList = NULL;
        UInt32 tapListSize = sizeof(tapList);
        status = AudioObjectGetPropertyData(_aggregate, &tapListAddress, 0, NULL, &tapListSize, &tapList);
        BOOL containsTapUid = status == noErr && tapList
            && cfArrayContainsString(tapList, description.UUID.UUIDString);
        if (tapList) CFRelease(tapList);
        if (!containsTapUid)
            @throw [NSException exceptionWithName:@"MachiyaVoice" reason:@"The published aggregate does not contain the muted process tap." userInfo:nil];

        if (!aggregateHasActiveSubTap(_aggregate))
            @throw [NSException exceptionWithName:@"MachiyaVoice" reason:@"The aggregate did not report the active muted sub-tap." userInfo:nil];

        AudioObjectPropertyAddress subDevicesAddress = {
            kAudioAggregateDevicePropertyFullSubDeviceList, kAudioObjectPropertyScopeGlobal,
            kAudioObjectPropertyElementMain
        };
        CFArrayRef subDevices = NULL;
        UInt32 subDevicesSize = sizeof(subDevices);
        status = AudioObjectGetPropertyData(_aggregate, &subDevicesAddress, 0, NULL, &subDevicesSize, &subDevices);
        BOOL tapOnly = status == noErr && subDevices && CFArrayGetCount(subDevices) == 0;
        if (subDevices) CFRelease(subDevices);
        if (!tapOnly)
            @throw [NSException exceptionWithName:@"MachiyaVoice" reason:@"The public voice input unexpectedly contains a hardware sub-device." userInfo:nil];
    } else {
        @throw [NSException exceptionWithName:@"MachiyaVoice" reason:@"Voice Input requires macOS 14.2 or newer for CoreAudio process taps." userInfo:nil];
    }
}

- (BOOL)synchronizeSystemMute:(BOOL)muted expectation:(int)expectation error:(NSError **)error {
    atomic_store_explicit(&manualMuteExpectation, expectation, memory_order_release);
    NSError *requestError = nil;
    BOOL accepted = [[AVAudioApplication sharedInstance] setInputMuted:muted error:&requestError];
    if (!accepted) {
        atomic_store_explicit(&manualMuteExpectation, -1, memory_order_release);
        if (error) *error = requestError ?: [NSError errorWithDomain:@"MachiyaVoice" code:7 userInfo:@{NSLocalizedDescriptionKey:@"macOS rejected the input mute state change."}];
        return NO;
    }
    BOOL actual = AVAudioApplication.sharedInstance.inputMuted;
    [self applyMuted:actual];
    if (actual != muted) {
        atomic_store_explicit(&manualMuteExpectation, -1, memory_order_release);
        if (error) *error = [NSError errorWithDomain:@"MachiyaVoice" code:8 userInfo:@{NSLocalizedDescriptionKey:@"macOS did not apply the requested input mute state."}];
        return NO;
    }
    return YES;
}

- (AVAudioEngine *)startInputStabilizer:(NSError **)error {
    AVAudioEngine *reader = [[AVAudioEngine alloc] init];
    @try {
        OSStatus routeStatus = currentDevice(reader.inputNode.audioUnit, _inputDevice);
        if (routeStatus != noErr)
            @throw [NSException exceptionWithName:@"MachiyaVoice" reason:[NSString stringWithFormat:@"Could not select the explicit Bluetooth microphone for stabilization: %@", fourCC(routeStatus)] userInfo:nil];
        [reader.inputNode installTapOnBus:0 bufferSize:1024 format:nil block:^(AVAudioPCMBuffer *buffer, AVAudioTime *when) {
            (void)buffer;
            (void)when;
        }];
        [reader prepare];
        NSError *startError = nil;
        if (![reader startAndReturnError:&startError])
            @throw [NSException exceptionWithName:@"MachiyaVoice" reason:startError.localizedDescription ?: @"Could not stabilize the selected Bluetooth microphone." userInfo:nil];
        for (NSUInteger step = 0; step < 12; step++) {
            if (!reader.isRunning)
                @throw [NSException exceptionWithName:@"MachiyaVoice" reason:@"The temporary Bluetooth microphone stabilizer stopped before settling." userInfo:nil];
            [NSThread sleepForTimeInterval:0.05];
        }
        if (!reader.isRunning)
            @throw [NSException exceptionWithName:@"MachiyaVoice" reason:@"The temporary Bluetooth microphone stabilizer stopped before settling." userInfo:nil];
        return reader;
    } @catch (NSException *exception) {
        [reader stop];
        @try { [reader.inputNode removeTapOnBus:0]; } @catch (__unused NSException *ignored) {}
        if (error) *error = [NSError errorWithDomain:@"MachiyaVoice" code:15 userInfo:@{NSLocalizedDescriptionKey:exception.reason ?: @"Could not stabilize the selected Bluetooth microphone."}];
        return nil;
    }
}

- (BOOL)failEngineStartWithError:(NSError **)error code:(NSInteger)code message:(NSString *)message {
    invalidateTopology(self);
    atomic_store_explicit(&audioActive, false, memory_order_release);
    [_captureEngine stop];
    [_renderEngine stop];
    if (error) *error = [NSError errorWithDomain:@"MachiyaVoice" code:code userInfo:@{NSLocalizedDescriptionKey:message}];
    return NO;
}

- (BOOL)startEnginePair:(NSError **)error {
    NSError *engineError = nil;
    atomic_store_explicit(&audioActive, false, memory_order_release);
    invalidateTopology(self);
    AVAudioEngine *stabilizer = [self startInputStabilizer:error];
    if (!stabilizer) return NO;
    @try {
    if (![_captureEngine startAndReturnError:&engineError]) {
        if (error) *error = engineError ?: [NSError errorWithDomain:@"MachiyaVoice" code:9 userInfo:@{NSLocalizedDescriptionKey:@"Could not start the selected Bluetooth microphone."}];
        return NO;
    }
    if (![_renderEngine startAndReturnError:&engineError]) {
        [_captureEngine stop];
        if (error) *error = engineError ?: [NSError errorWithDomain:@"MachiyaVoice" code:10 userInfo:@{NSLocalizedDescriptionKey:@"Could not start the muted Bluetooth carrier output."}];
        return NO;
    }

    // Startup itself emits configuration notifications. Revalidate against the
    // current generation, then retry briefly if another notification crosses
    // the check. Rate/channel changes remain the job of checkTopology.
    const NSUInteger maxAttempts = 4;
    for (NSUInteger attempt = 0; attempt < maxAttempts; attempt++) {
        uint64_t generation = topologyGeneration(self);
        BOOL tapActive = [self publishedTapIsActive];
        AudioDeviceID nextInput = deviceForUID(_inputUID);
        AudioDeviceID nextOutput = deviceForUID(_outputUID);
        BOOL devicesValid = nextInput == _inputDevice && nextOutput == _outputDevice
            && validBluetoothDevice(nextInput, kAudioDevicePropertyScopeInput)
            && validBluetoothDevice(nextOutput, kAudioDevicePropertyScopeOutput);
        BOOL enginesRunning = _captureEngine.isRunning && _renderEngine.isRunning;

        if (topologyGeneration(self) != generation) {
            if (attempt + 1 < maxAttempts) [NSThread sleepForTimeInterval:0.02];
            continue;
        }
        if (!enginesRunning)
            return [self failEngineStartWithError:error code:13 message:@"The capture or carrier engine stopped while Voice Input was starting. Audio stayed muted and was stopped; reconnect the Bluetooth device and try again."];
        if (!devicesValid)
            return [self failEngineStartWithError:error code:14 message:@"A selected Bluetooth microphone or carrier output changed or disappeared while Voice Input was starting. Audio stayed muted and was stopped; choose both roles again."];
        if (!tapActive)
            return [self failEngineStartWithError:error code:11 message:@"The real muted process tap or public Machiya Voice Input failed revalidation after both audio engines started. Audio stayed muted and was stopped."];
        if (tryAllowTopology(self, generation)) {
            atomic_store_explicit(&audioActive, true, memory_order_release);
            return YES;
        }
        if (attempt + 1 < maxAttempts) [NSThread sleepForTimeInterval:0.02];
    }
    return [self failEngineStartWithError:error code:12 message:@"The Bluetooth audio topology kept changing during startup, so Voice Input was stopped before enabling audio. Wait for Bluetooth to settle, then try again."];
    } @finally {
        [stabilizer stop];
        @try { [stabilizer.inputNode removeTapOnBus:0]; } @catch (__unused NSException *ignored) {}
    }
}

- (void)startAudio {
    if (atomic_load(&finishedFlag)) return;
    NSError *error = nil;
    // Start muted and synchronize AVAudioApplication so the next manual or
    // stem action toggles from a deliberate, known system state.
    if (![self synchronizeSystemMute:YES expectation:2 error:&error]) {
        [self finishWithError:error.localizedDescription deviceLost:NO];
        return;
    }
    @try {
        [self installPublishedInput];
    } @catch (NSException *exception) {
        [self finishWithError:exception.reason ?: @"Could not publish the muted voice input." deviceLost:NO];
        return;
    }
    if (![self startEnginePair:&error]) {
        [self finishWithError:error.localizedDescription deviceLost:NO];
        return;
    }
    UInt32 aggregateInputs = streamChannels(_aggregate, kAudioDevicePropertyScopeInput);
    emitLine([NSString stringWithFormat:@"ACK|engines-started|capture=1|output=1|aggregate=%u|muted=%d",
        aggregateInputs, AVAudioApplication.sharedInstance.inputMuted ? 1 : 0]);
}

- (void)scheduleTopologyCheck {
    invalidateTopology(self);
    if (atomic_exchange_explicit(&topologyCheckScheduled, true, memory_order_acq_rel)) return;
    __weak MIVoiceHelper *weakSelf = self;
    dispatch_async(dispatch_get_main_queue(), ^{
        MIVoiceHelper *strongSelf = weakSelf;
        if (!strongSelf) return;
        atomic_store_explicit(&strongSelf->topologyCheckScheduled, false, memory_order_release);
        [strongSelf checkTopology];
    });
}

- (BOOL)publishedTapIsActive {
    if (_tap == kAudioObjectUnknown || _aggregate == kAudioObjectUnknown) return NO;
    if (deviceForUID(MIInputUID) != _aggregate) return NO;

    if (!systemTapListContains(_tap)) return NO;

    AudioObjectPropertyAddress descriptionAddress = {
        kAudioTapPropertyDescription, kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    CFTypeRef rawProperty = NULL;
    UInt32 propertySize = sizeof(rawProperty);
    OSStatus status = AudioObjectGetPropertyData(_tap, &descriptionAddress, 0, NULL,
        &propertySize, &rawProperty);
    id propertyValue = rawProperty ? CFBridgingRelease(rawProperty) : nil;
    BOOL mutedTap = status == noErr && [propertyValue isKindOfClass:CATapDescription.class]
        && ((CATapDescription *)propertyValue).muteBehavior == CATapMuted
        && !((CATapDescription *)propertyValue).privateTap;
    if (!mutedTap) return NO;

    return aggregateHasActiveSubTap(_aggregate)
        && streamChannels(_aggregate, kAudioDevicePropertyScopeInput) > 0;
}

- (void)checkTopology {
    if (atomic_load(&finishedFlag)) return;
    uint64_t generation = topologyGeneration(self);
    if (atomic_load(&audioActive) && ![self publishedTapIsActive]) {
        [self applyMuted:YES];
        [self finishWithError:@"The muted process tap or its public aggregate disappeared. The carrier was stopped to prevent audible feedback." deviceLost:NO];
        return;
    }
    AudioDeviceID nextInput = deviceForUID(_inputUID);
    AudioDeviceID nextOutput = deviceForUID(_outputUID);
    if (!validBluetoothDevice(nextInput, kAudioDevicePropertyScopeInput)
            || !validBluetoothDevice(nextOutput, kAudioDevicePropertyScopeOutput)) {
        [self finishWithError:@"A selected Bluetooth microphone or carrier output disappeared. Voice input was muted and stopped; choose both roles again after reconnecting." deviceLost:YES];
        return;
    }

    BOOL changed = nextInput != _inputDevice || nextOutput != _outputDevice
        || fabs(nominalSampleRate(nextInput) - _preparedInputRate) > 0.5
        || fabs(nominalSampleRate(nextOutput) - _preparedOutputRate) > 0.5
        || streamChannels(nextInput, kAudioDevicePropertyScopeInput) != _preparedInputChannels
        || streamChannels(nextOutput, kAudioDevicePropertyScopeOutput) != _preparedOutputChannels;
    if (changed) {
        [self reconfigureForTopologyChange];
    } else if (atomic_load(&audioActive)) {
        (void)tryAllowTopology(self, generation);
    }
}

- (void)reconfigureForTopologyChange {
    if (atomic_load(&finishedFlag)) return;
    invalidateTopology(self);
    atomic_store_explicit(&audioActive, false, memory_order_release);
    // Keep the old tap in place until output is stopped; then rebuild mute-first.
    [self applyMuted:YES];
    [self unregisterListeners];
    [self removeEngineObservers];
    [_captureEngine stop];
    [_renderEngine stop];
    if (_captureEngine) [_captureEngine.inputNode removeTapOnBus:0];
    [self destroyPublishedInput];
    _queue = machiya_voice_queue_create(192000);
    if (_queue == NULL) {
        [self finishWithError:@"Could not allocate a fresh bounded audio queue while rebinding Bluetooth devices." deviceLost:NO];
        return;
    }
    machiya_voice_queue_set_muted(_queue, true);
    dispatch_async(self.logQueue, ^{
        emitLine(@"EVENT|source=topology|action=reconfigure|muted=1");
    });

    _inputDevice = deviceForUID(_inputUID);
    _outputDevice = deviceForUID(_outputUID);
    NSError *error = nil;
    if (![self configureAudio:&error] || ![self registerListeners]) {
        [self finishWithError:error.localizedDescription ?: @"Could not rebind the selected Bluetooth audio devices." deviceLost:YES];
        return;
    }
    if (![self synchronizeSystemMute:YES expectation:2 error:&error]) {
        [self finishWithError:error.localizedDescription deviceLost:NO];
        return;
    }
    @try {
        [self installPublishedInput];
    } @catch (NSException *exception) {
        [self finishWithError:exception.reason ?: @"Could not republish the muted voice input after a device change." deviceLost:NO];
        return;
    }
    if (![self startEnginePair:&error]) {
        [self finishWithError:error.localizedDescription deviceLost:NO];
        return;
    }
    UInt32 aggregateInputs = streamChannels(_aggregate, kAudioDevicePropertyScopeInput);
    emitLine([NSString stringWithFormat:@"ACK|engines-restarted|capture=1|output=1|aggregate=%u|muted=1",
        aggregateInputs]);
}

- (void)setManualMuted:(BOOL)muted {
    if (atomic_load(&finishedFlag)) return;
    if (!atomic_load(&audioActive)) {
        emitLine(@"EVENT|source=local-manual|action=rejected-inactive|muted=0");
        return;
    }
    NSError *error = nil;
    if (![self synchronizeSystemMute:muted expectation:muted ? 1 : 0 error:&error]) {
        [self finishWithError:error.localizedDescription deviceLost:NO];
        return;
    }
    emitLine([NSString stringWithFormat:@"EVENT|source=local-manual|action=request-%@|muted=%d",
        muted ? @"mute" : @"unmute", muted ? 1 : 0]);
    emitLine([NSString stringWithFormat:@"ACK|manual-mute|muted=%d",
        AVAudioApplication.sharedInstance.inputMuted ? 1 : 0]);
}

- (void)finishWithError:(NSString *)message deviceLost:(BOOL)deviceLost {
    if (atomic_exchange(&finishedFlag, true)) return;
    invalidateTopology(self);
    [self applyMuted:YES];
    atomic_store_explicit(&audioActive, false, memory_order_release);
    [self unregisterListeners];
    [self removeEngineObservers];
    [[NSNotificationCenter defaultCenter] removeObserver:_muteStateObserver];
    _muteStateObserver = nil;
    [[AVAudioApplication sharedInstance] setInputMuteStateChangeHandler:nil error:nil];
    [_captureEngine stop];
    [_renderEngine stop];
    if (_captureEngine) [_captureEngine.inputNode removeTapOnBus:0];
    [self destroyPublishedInput];
    if (deviceLost) emitLine([NSString stringWithFormat:@"DEVICE-LOST|%@", message]);
    else if (message) emitLine([NSString stringWithFormat:@"ERROR|%@", message]);
    CFRunLoopStop(CFRunLoopGetMain());
}

@end

static OSStatus voiceDeviceChanged(AudioObjectID object, UInt32 count,
        const AudioObjectPropertyAddress *addresses, void *context) {
    (void)object;
    (void)count;
    (void)addresses;
    MIVoiceHelper *helper = (__bridge MIVoiceHelper *)context;
    [helper scheduleTopologyCheck];
    return noErr;
}

static OSStatus addVoiceListener(AudioObjectID object, AudioObjectPropertySelector selector,
        AudioObjectPropertyScope scope, MIVoiceHelper *helper) {
    AudioObjectPropertyAddress address = {selector, scope, kAudioObjectPropertyElementMain};
    return AudioObjectAddPropertyListener(object, &address, voiceDeviceChanged, (__bridge void *)helper);
}

static OSStatus removeVoiceListener(AudioObjectID object, AudioObjectPropertySelector selector,
        AudioObjectPropertyScope scope, MIVoiceHelper *helper) {
    AudioObjectPropertyAddress address = {selector, scope, kAudioObjectPropertyElementMain};
    return AudioObjectRemovePropertyListener(object, &address, voiceDeviceChanged, (__bridge void *)helper);
}

@interface MIVoicePhysicalCaptureDelegate : NSObject <AVCaptureAudioDataOutputSampleBufferDelegate>
@end

@implementation MIVoicePhysicalCaptureDelegate
- (void)captureOutput:(AVCaptureOutput *)output didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer
       fromConnection:(AVCaptureConnection *)connection {
    (void)output;
    (void)sampleBuffer;
    (void)connection;
}
@end

static NSObject *gPhysicalLock;
static dispatch_queue_t gPhysicalLogQueue;
static AVCaptureSession *gPhysicalSession;
static MIVoicePhysicalCaptureDelegate *gPhysicalCaptureDelegate;
static id<NSObject> gPhysicalObserver;
static id<NSObject> gPhysicalInterruptionObserver;
static id<NSObject> gPhysicalResumptionObserver;
static dispatch_source_t gPhysicalWatchdogTimer;
static BOOL gPhysicalInterrupted;
static NSUInteger gPhysicalWatchdogFailures;
static AudioDeviceID gPhysicalDevice;
static NSString *gPhysicalUID;
static BOOL gPhysicalOriginalMuted;
static BOOL gPhysicalChangedMute;
static BOOL gPhysicalLastWrittenMuted;
static BOOL gPhysicalFinished;
typedef enum { MIPhysicalSystemRequest, MIPhysicalAppSync, MIPhysicalManualRequest } MIPhysicalOrigin;
static _Atomic(MIPhysicalOrigin) gPhysicalOrigin;

static BOOL miPhysicalDeviceMatchesUID(AudioDeviceID device, NSString *uid) {
    AudioObjectPropertyAddress address = {
        kAudioDevicePropertyDeviceUID, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain
    };
    CFStringRef value = NULL;
    UInt32 size = sizeof(value);
    if (AudioObjectGetPropertyData(device, &address, 0, NULL, &size, &value) != noErr || !value)
        return NO;
    return [CFBridgingRelease(value) isEqualToString:uid];
}

static AudioDeviceID miLiveBluetoothInputForUID(NSString *uid) {
    if (!uid.length) return kAudioObjectUnknown;
    AudioObjectPropertyAddress listAddress = {
        kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain
    };
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &listAddress, 0, NULL, &size) != noErr)
        return kAudioObjectUnknown;
    NSMutableData *data = [NSMutableData dataWithLength:size];
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &listAddress, 0, NULL, &size, data.mutableBytes) != noErr)
        return kAudioObjectUnknown;
    AudioDeviceID *devices = data.mutableBytes;
    for (NSUInteger index = 0; index < size / sizeof(*devices); index++) {
        AudioDeviceID device = devices[index];
        if (validBluetoothDevice(device, kAudioDevicePropertyScopeInput)
                && miPhysicalDeviceMatchesUID(device, uid))
            return device;
    }
    return kAudioObjectUnknown;
}

static BOOL miPhysicalMuteIsSettable(AudioDeviceID device) {
    AudioObjectPropertyAddress address = {
        kAudioDevicePropertyMute, kAudioDevicePropertyScopeInput, kAudioObjectPropertyElementMain
    };
    Boolean settable = false;
    return AudioObjectIsPropertySettable(device, &address, &settable) == noErr && settable;
}

static BOOL miPhysicalReadMuted(AudioDeviceID device, BOOL *muted) {
    AudioObjectPropertyAddress address = {
        kAudioDevicePropertyMute, kAudioDevicePropertyScopeInput, kAudioObjectPropertyElementMain
    };
    UInt32 value = 0;
    UInt32 size = sizeof(value);
    if (AudioObjectGetPropertyData(device, &address, 0, NULL, &size, &value) != noErr)
        return NO;
    *muted = value != 0;
    return YES;
}

typedef enum { MIPhysicalLostDevice, MIPhysicalRetryRead, MIPhysicalReadOK } MIPhysicalReadResult;

// A successful HAL write may return before the device reports the new value.
// Read again for up to 60 ms without repeating the write.
static BOOL miPhysicalConfirmMute(BOOL requested, BOOL *actual, MIPhysicalReadResult (^readMute)(BOOL *)) {
    for (unsigned attempt = 0; attempt <= 12; attempt++) {
        if (attempt) usleep(5000);
        MIPhysicalReadResult result = readMute(actual);
        if (result == MIPhysicalLostDevice) return NO;
        if (result == MIPhysicalReadOK && *actual == requested) return YES;
    }
    return NO;
}

static BOOL miPhysicalSetAndConfirm(BOOL muted, BOOL *actual, OSStatus *status) {
    AudioObjectPropertyAddress address = {
        kAudioDevicePropertyMute, kAudioDevicePropertyScopeInput, kAudioObjectPropertyElementMain
    };
    UInt32 value = muted ? 1 : 0;
    *status = AudioObjectSetPropertyData(gPhysicalDevice, &address, 0, NULL, sizeof(value), &value);
    return *status == noErr && miPhysicalConfirmMute(muted, actual, ^MIPhysicalReadResult(BOOL *sample) {
        if (miLiveBluetoothInputForUID(gPhysicalUID) != gPhysicalDevice) return MIPhysicalLostDevice;
        return miPhysicalReadMuted(gPhysicalDevice, sample) ? MIPhysicalReadOK : MIPhysicalRetryRead;
    });
}

static BOOL miPhysicalWriteMuted(BOOL muted, NSString *source) {
    @synchronized (gPhysicalLock) {
        if (gPhysicalFinished || !validBluetoothDevice(gPhysicalDevice, kAudioDevicePropertyScopeInput)
                || !miPhysicalDeviceMatchesUID(gPhysicalDevice, gPhysicalUID)
                || miLiveBluetoothInputForUID(gPhysicalUID) != gPhysicalDevice
                || !miPhysicalMuteIsSettable(gPhysicalDevice)) {
            emitLine([NSString stringWithFormat:@"ERROR|physical-hardware|source=%@|reason=unavailable-or-not-settable", source]);
            return NO;
        }
        BOOL currentMuted = NO;
        if (!miPhysicalReadMuted(gPhysicalDevice, &currentMuted)) {
            emitLine([NSString stringWithFormat:@"ACK|physical-hardware|source=%@|requested=%d|muted=0|confirmed=0|changed=0|error=readback",
                source, muted ? 1 : 0]);
            return NO;
        }
        if (currentMuted == muted) {
            emitLine([NSString stringWithFormat:@"ACK|physical-hardware|source=%@|requested=%d|muted=%d|confirmed=1|changed=0",
                source, muted ? 1 : 0, currentMuted ? 1 : 0]);
            return YES;
        }
        OSStatus status = noErr;
        BOOL actual = NO;
        BOOL confirmed = miPhysicalSetAndConfirm(muted, &actual, &status);
        if (confirmed) {
            gPhysicalChangedMute = YES;
            gPhysicalLastWrittenMuted = muted;
        }
        emitLine([NSString stringWithFormat:@"ACK|physical-hardware|source=%@|requested=%d|muted=%d|confirmed=%d|changed=%d%@",
            source, muted ? 1 : 0, actual ? 1 : 0, confirmed ? 1 : 0, confirmed ? 1 : 0,
            status == noErr ? @"" : [NSString stringWithFormat:@"|error=%@", fourCC(status)]]);
        return confirmed;
    }
}

static void miPhysicalFinish(BOOL restore, NSString *message) {
    @synchronized (gPhysicalLock) {
        if (gPhysicalFinished) return;
        gPhysicalFinished = YES;
        [[AVAudioApplication sharedInstance] setInputMuteStateChangeHandler:nil error:nil];
        if (gPhysicalObserver)
            [[NSNotificationCenter defaultCenter] removeObserver:gPhysicalObserver];
        gPhysicalObserver = nil;
        if (gPhysicalInterruptionObserver)
            [[NSNotificationCenter defaultCenter] removeObserver:gPhysicalInterruptionObserver];
        gPhysicalInterruptionObserver = nil;
        if (gPhysicalResumptionObserver)
            [[NSNotificationCenter defaultCenter] removeObserver:gPhysicalResumptionObserver];
        gPhysicalResumptionObserver = nil;
        if (gPhysicalWatchdogTimer) dispatch_source_cancel(gPhysicalWatchdogTimer);
        gPhysicalWatchdogTimer = nil;
        [gPhysicalSession stopRunning];
        gPhysicalSession = nil;
        gPhysicalCaptureDelegate = nil;

        if (restore) {
            BOOL hasOwnedChange = gPhysicalChangedMute && gPhysicalLastWrittenMuted != gPhysicalOriginalMuted;
            BOOL ours = validBluetoothDevice(gPhysicalDevice, kAudioDevicePropertyScopeInput)
                && miPhysicalDeviceMatchesUID(gPhysicalDevice, gPhysicalUID)
                && miLiveBluetoothInputForUID(gPhysicalUID) == gPhysicalDevice
                && miPhysicalMuteIsSettable(gPhysicalDevice);
            BOOL currentMuted = NO;
            if (!hasOwnedChange) {
                emitLine(@"STATUS|physical-restore|restored=0|reason=no-owned-change");
            } else if (!ours) {
                emitLine(@"STATUS|physical-restore|restored=0|reason=uid-no-longer-owned");
            } else if (!miPhysicalReadMuted(gPhysicalDevice, &currentMuted)) {
                emitLine(@"STATUS|physical-restore|restored=0|reason=readback-failed");
            } else if (currentMuted != gPhysicalLastWrittenMuted) {
                emitLine([NSString stringWithFormat:@"STATUS|physical-restore|restored=0|reason=hardware-changed-externally|muted=%d",
                    currentMuted ? 1 : 0]);
            } else {
                OSStatus status = noErr;
                BOOL actual = NO;
                BOOL restored = miPhysicalSetAndConfirm(gPhysicalOriginalMuted, &actual, &status);
                emitLine([NSString stringWithFormat:@"STATUS|physical-restore|restored=%d|muted=%d",
                    restored ? 1 : 0, actual ? 1 : 0]);
            }
        }
    }
    if (message) emitLine([NSString stringWithFormat:@"ERROR|physical|%@", message]);
    CFRunLoopStop(CFRunLoopGetMain());
}

// The same AVAudioApplication handler receives local changes and Bluetooth
// requests. Mirroring a hardware observation into the app must never write it back.
static BOOL miPhysicalSetApplicationMute(BOOL muted, MIPhysicalOrigin origin, NSError **error) {
    atomic_store(&gPhysicalOrigin, origin);
    BOOL accepted = [AVAudioApplication.sharedInstance setInputMuted:muted error:error];
    atomic_store(&gPhysicalOrigin, MIPhysicalSystemRequest);
    return accepted;
}

static void miPhysicalRequestMuted(BOOL muted) {
    NSError *error = nil;
    if (!miPhysicalSetApplicationMute(muted, MIPhysicalManualRequest, &error)) {
        emitLine([NSString stringWithFormat:@"ERROR|physical-request|requested=%d|%@", muted ? 1 : 0,
            error.localizedDescription ?: @"macOS rejected the input mute state change."]);
        return;
    }
    BOOL actual = NO;
    BOOL readable = miPhysicalReadMuted(gPhysicalDevice, &actual);
    emitLine([NSString stringWithFormat:@"STATUS|physical-request|requested=%d|application=%d|muted=%d|readback=%d",
        muted ? 1 : 0, AVAudioApplication.sharedInstance.inputMuted ? 1 : 0, actual ? 1 : 0, readable ? 1 : 0]);
}

static int miVoicePhysicalMain(void) {
    gPhysicalLock = [[NSObject alloc] init];
    gPhysicalLogQueue = dispatch_queue_create("com.wandeber.machiya.physical-voice-log", DISPATCH_QUEUE_SERIAL);
    gPhysicalUID = [NSProcessInfo processInfo].environment[@"MACHIYA_VOICE_INPUT_DEVICE_UID"];
    gPhysicalDevice = gPhysicalUID.length ? deviceForUID(gPhysicalUID) : kAudioObjectUnknown;
    if (!validBluetoothDevice(gPhysicalDevice, kAudioDevicePropertyScopeInput)
            || !miPhysicalDeviceMatchesUID(gPhysicalDevice, gPhysicalUID)
            || !miPhysicalMuteIsSettable(gPhysicalDevice)
            || !miPhysicalReadMuted(gPhysicalDevice, &gPhysicalOriginalMuted)) {
        emitLine(@"ERROR|physical|selected Bluetooth input UID is unavailable, is not the resolved device, or has no settable input mute");
        return 1;
    }
    if (AVAudioApplication.sharedInstance.recordPermission != AVAudioApplicationRecordPermissionGranted) {
        emitLine(@"ERROR|physical|microphone permission is required");
        return 1;
    }

    NSError *captureError = nil;
    AVCaptureDevice *captureDevice = [AVCaptureDevice deviceWithUniqueID:gPhysicalUID];
    if (!captureDevice || ![captureDevice.uniqueID isEqualToString:gPhysicalUID]) {
        emitLine(@"ERROR|physical|AVCaptureDevice did not resolve to exactly the selected UID");
        return 1;
    }
    AVCaptureDeviceInput *captureInput = [AVCaptureDeviceInput deviceInputWithDevice:captureDevice error:&captureError];
    if (!captureInput) {
        emitLine([NSString stringWithFormat:@"ERROR|physical|%@", captureError.localizedDescription ?: @"Could not open the selected input."]);
        return 1;
    }
    AVCaptureAudioDataOutput *captureOutput = [[AVCaptureAudioDataOutput alloc] init];
    gPhysicalCaptureDelegate = [[MIVoicePhysicalCaptureDelegate alloc] init];
    [captureOutput setSampleBufferDelegate:gPhysicalCaptureDelegate queue:gPhysicalLogQueue];
    gPhysicalSession = [[AVCaptureSession alloc] init];
    [gPhysicalSession beginConfiguration];
    if (![gPhysicalSession canAddInput:captureInput] || ![gPhysicalSession canAddOutput:captureOutput]) {
        [gPhysicalSession commitConfiguration];
        miPhysicalFinish(NO, @"Could not configure the physical-only capture session.");
        return 1;
    }
    [gPhysicalSession addInput:captureInput];
    [gPhysicalSession addOutput:captureOutput];
    [gPhysicalSession commitConfiguration];
    [gPhysicalSession startRunning];
    if (!gPhysicalSession.isRunning) {
        miPhysicalFinish(NO, @"Could not start the physical-only capture session.");
        return 1;
    }
    gPhysicalInterrupted = NO;
    gPhysicalWatchdogFailures = 0;
    gPhysicalInterruptionObserver = [[NSNotificationCenter defaultCenter]
        addObserverForName:AVCaptureSessionWasInterruptedNotification
                    object:gPhysicalSession
                     queue:[NSOperationQueue mainQueue]
                usingBlock:^(__unused NSNotification *notification) {
                    gPhysicalInterrupted = YES;
                }];
    gPhysicalResumptionObserver = [[NSNotificationCenter defaultCenter]
        addObserverForName:AVCaptureSessionInterruptionEndedNotification
                    object:gPhysicalSession
                     queue:[NSOperationQueue mainQueue]
                usingBlock:^(__unused NSNotification *notification) {
                    gPhysicalInterrupted = NO;
                    gPhysicalWatchdogFailures = 0;
                }];

    NSError *handlerError = nil;
    BOOL handlerInstalled = [[AVAudioApplication sharedInstance]
        setInputMuteStateChangeHandler:^BOOL(BOOL inputShouldBeMuted) {
            MIPhysicalOrigin origin = atomic_load(&gPhysicalOrigin);
            if (origin == MIPhysicalAppSync) {
                BOOL actual = NO;
                return miLiveBluetoothInputForUID(gPhysicalUID) == gPhysicalDevice
                    && miPhysicalReadMuted(gPhysicalDevice, &actual) && actual == inputShouldBeMuted;
            }
            return miPhysicalWriteMuted(inputShouldBeMuted,
                origin == MIPhysicalManualRequest ? @"local-manual" : @"system-request");
        } error:&handlerError];
    if (!handlerInstalled) {
        miPhysicalFinish(NO, handlerError.localizedDescription ?: @"macOS rejected the input mute handler.");
        return 1;
    }
    gPhysicalObserver = [[NSNotificationCenter defaultCenter]
        addObserverForName:AVAudioApplicationInputMuteStateChangeNotification
                    object:[AVAudioApplication sharedInstance]
                     queue:nil
                usingBlock:^(NSNotification *notification) {
                    NSNumber *state = notification.userInfo[AVAudioApplicationMuteStateKey];
                    if (!state) return;
                    BOOL muted = state.boolValue;
                    dispatch_async(gPhysicalLogQueue, ^{
                        @synchronized (gPhysicalLock) {
                            emitLine([NSString stringWithFormat:@"EVENT|source=application-state|action=%@|application=%d",
                                muted ? @"mute" : @"unmute", muted ? 1 : 0]);
                        }
                    });
                }];

    AudioDeviceID currentDevice = miLiveBluetoothInputForUID(gPhysicalUID);
    BOOL currentMuted = NO;
    if (currentDevice != gPhysicalDevice || !miPhysicalMuteIsSettable(currentDevice)
            || !miPhysicalReadMuted(gPhysicalDevice, &currentMuted)) {
        miPhysicalFinish(NO, @"The selected microphone lost its UID, live HAL object, or settable mute before initial synchronization.");
        return 1;
    }
    gPhysicalOriginalMuted = currentMuted;
    NSError *syncError = nil;
    if (!miPhysicalSetApplicationMute(gPhysicalOriginalMuted, MIPhysicalAppSync, &syncError)) {
        miPhysicalFinish(NO, syncError.localizedDescription ?: @"Could not synchronize the initial application mute state.");
        return 1;
    }
    BOOL initialMuted = NO;
    if (!miPhysicalReadMuted(gPhysicalDevice, &initialMuted) || initialMuted != gPhysicalOriginalMuted) {
        miPhysicalFinish(NO, @"Initial application-state synchronization changed hardware mute.");
        return 1;
    }
    emitLine([NSString stringWithFormat:@"STATUS|physical|uid=%@|original=%d|muted=%d|handler=1|notification=1|session=1",
        gPhysicalUID, gPhysicalOriginalMuted ? 1 : 0, initialMuted ? 1 : 0]);
    emitLine(@"READY|physical=1");

    dispatch_source_t watchdog = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
    dispatch_source_set_timer(watchdog, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC),
        NSEC_PER_SEC, (uint64_t)(100 * NSEC_PER_MSEC));
    dispatch_source_set_event_handler(watchdog, ^{
        if (gPhysicalFinished) return;
        BOOL unhealthy = !gPhysicalSession.isRunning || gPhysicalInterrupted
            || miLiveBluetoothInputForUID(gPhysicalUID) != gPhysicalDevice;
        if (!unhealthy) {
            gPhysicalWatchdogFailures = 0;
            BOOL hardwareMuted = NO;
            @synchronized(gPhysicalLock) {
                if (!miPhysicalReadMuted(gPhysicalDevice, &hardwareMuted)) return;
                BOOL last = gPhysicalChangedMute ? gPhysicalLastWrittenMuted : gPhysicalOriginalMuted;
                if (hardwareMuted == last) return;
                // Another app took ownership. Preserve its choice when stopping.
                gPhysicalOriginalMuted = hardwareMuted;
                gPhysicalChangedMute = NO;
                emitLine([NSString stringWithFormat:@"STATUS|physical|source=external|muted=%d", hardwareMuted ? 1 : 0]);
            }
            if (!miPhysicalSetApplicationMute(hardwareMuted, MIPhysicalAppSync, NULL))
                miPhysicalFinish(NO, @"The hardware mute state changed and could not be synchronized.");
            return;
        }
        if (++gPhysicalWatchdogFailures < 2) return;
        NSString *reason = gPhysicalInterrupted ? @"The physical capture session was interrupted."
            : !gPhysicalSession.isRunning ? @"The physical capture session stopped unexpectedly."
            : @"The selected UID now belongs to a different live HAL device object.";
        miPhysicalFinish(NO, reason);
    });
    gPhysicalWatchdogTimer = watchdog;
    dispatch_resume(watchdog);

    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        char line[512];
        while (fgets(line, sizeof(line), stdin)) {
            line[strcspn(line, "\r\n")] = 0;
            NSString *command = [NSString stringWithUTF8String:line];
            dispatch_async(dispatch_get_main_queue(), ^{
                if (gPhysicalFinished) return;
                if ([command isEqual:@"MUTE"]) miPhysicalRequestMuted(YES);
                else if ([command isEqual:@"UNMUTE"]) miPhysicalRequestMuted(NO);
                else if ([command isEqual:@"STOP"]) miPhysicalFinish(YES, nil);
                else if ([command isEqual:@"QUIT"]) miPhysicalFinish(NO, nil);
            });
        }
        dispatch_async(dispatch_get_main_queue(), ^{
            // Only explicit STOP authorizes restoring the original mute. If the
            // parent crashed, never reopen a microphone the user just muted.
            miPhysicalFinish(NO, nil);
        });
    });
    CFRunLoopRun();
    return 0;
}

static MIVoiceHelper *gHelper;

int mi_voice_helper_main(void) {
    @autoreleasepool {
        BOOL physical = [[[NSProcessInfo processInfo].environment objectForKey:@"MACHIYA_VOICE_PHYSICAL"] isEqualToString:@"1"];
        if (physical)
            return miVoicePhysicalMain();
        if (!MIEnableVirtualInput) {
            emitLine(@"ERROR|Virtual Input is disabled; only physical AirPods hardware mute can start.");
            return 1;
        }
        if (@available(macOS 14.2, *)) {
            // Process taps are available on this host.
        } else {
            emitLine(@"ERROR|Voice Input requires macOS 14.2 or newer for public CoreAudio process taps. No microphone or output device was opened.");
            return 1;
        }
        gHelper = [[MIVoiceHelper alloc] init];
        AVAudioApplicationRecordPermission permission = AVAudioApplication.sharedInstance.recordPermission;
        if (permission == AVAudioApplicationRecordPermissionUndetermined) {
            dispatch_semaphore_t finished = dispatch_semaphore_create(0);
            [AVAudioApplication requestRecordPermissionWithCompletionHandler:^(BOOL granted) {
                (void)granted;
                dispatch_semaphore_signal(finished);
            }];
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
                dispatch_semaphore_wait(finished, DISPATCH_TIME_FOREVER);
                dispatch_async(dispatch_get_main_queue(), ^{
                    if (AVAudioApplication.sharedInstance.recordPermission != AVAudioApplicationRecordPermissionGranted) {
                        [gHelper finishWithError:@"Microphone permission is required. Enable Machiya in System Settings > Privacy & Security > Microphone, then try Start again." deviceLost:NO];
                    } else {
                        NSError *error = nil;
                        if (![gHelper prepareAudio:&error]) [gHelper finishWithError:error.localizedDescription deviceLost:NO];
                        else emitLine(@"READY");
                    }
                });
            });
        } else if (permission != AVAudioApplicationRecordPermissionGranted) {
            [gHelper finishWithError:@"Microphone permission is required. Enable Machiya in System Settings > Privacy & Security > Microphone, then try Start again." deviceLost:NO];
            return 1;
        } else {
            NSError *error = nil;
            if (![gHelper prepareAudio:&error]) {
                [gHelper finishWithError:error.localizedDescription deviceLost:NO];
                return 1;
            }
            emitLine(@"READY");
        }

        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            char line[512];
            while (fgets(line, sizeof(line), stdin)) {
                line[strcspn(line, "\r\n")] = 0;
                NSString *command = [NSString stringWithUTF8String:line];
                dispatch_async(dispatch_get_main_queue(), ^{
                    if (atomic_load(&gHelper->finishedFlag)) return;
                    if ([command isEqual:@"GO"]) [gHelper startAudio];
                    else if ([command isEqual:@"MUTE"]) [gHelper setManualMuted:YES];
                    else if ([command isEqual:@"UNMUTE"]) [gHelper setManualMuted:NO];
                    else if ([command isEqual:@"STOP"]) [gHelper finishWithError:nil deviceLost:NO];
                });
            }
            dispatch_async(dispatch_get_main_queue(), ^{
                if (!atomic_load(&gHelper->finishedFlag)) [gHelper finishWithError:@"Machiya stopped before voice input closed." deviceLost:NO];
            });
        });
        [[NSRunLoop mainRunLoop] run];
        [gHelper.captureEngine stop];
        [gHelper.renderEngine stop];
        [gHelper destroyPublishedInput];
        return atomic_load(&gHelper->finishedFlag) ? 3 : 0;
    }
}

typedef NS_ENUM(NSInteger, MIVoiceState) {
    MIVoiceStopped, MIVoiceStarting, MIVoiceActive, MIVoiceStopping, MIVoiceFailed,
    MIVoiceWaitingForDevice, MIVoiceWaitingForPermission, MIVoiceRecovering,
    MIVoiceInputMuteUnavailable
};

typedef NS_ENUM(NSInteger, MIVoiceMode) {
    MIVoiceModePhysical, MIVoiceModeVirtual
};

static NSString *stateName(MIVoiceState state) {
    switch (state) {
        case MIVoiceStopped: return @"stopped";
        case MIVoiceStarting: return @"starting";
        case MIVoiceActive: return @"active";
        case MIVoiceStopping: return @"stopping";
        case MIVoiceFailed: return @"failed";
        case MIVoiceWaitingForDevice: return @"waiting for device";
        case MIVoiceWaitingForPermission: return @"waiting for microphone permission";
        case MIVoiceRecovering: return @"recovering";
        case MIVoiceInputMuteUnavailable: return @"input mute unavailable";
    }
}

static NSString *modeName(MIVoiceMode mode) {
    return mode == MIVoiceModePhysical ? @"physical" : @"virtual";
}

static NSString *muteStateName(BOOL confirmed, BOOL muted) {
    if (!confirmed) return @"mute state unconfirmed";
    return muted ? @"muted" : @"unmuted";
}

static NSTimeInterval const MIPhysicalPollInterval = 1.0;
static NSString *const MIPhysicalPreference = @"MachiyaAirPodsMute";

@interface MIVoiceManager : NSObject
@property(nonatomic, readonly) NSUserDefaults *preferences;
@property(nonatomic) BOOL resumeOnLaunch;
@property(nonatomic) MIVoiceState state;
@property(nonatomic) MIVoiceMode mode;
@property(nonatomic) BOOL muted;
@property(nonatomic) BOOL muteConfirmed;
@property(nonatomic) BOOL manualPending;
@property(nonatomic, copy) NSString *selectedInputUID;
@property(nonatomic, copy) NSString *selectedInputName;
@property(nonatomic, copy) NSString *selectedOutputUID;
@property(nonatomic, copy) NSString *selectedOutputName;
@property(nonatomic) BOOL armed;
@property(nonatomic, copy) NSString *armedInputUID;
@property(nonatomic, copy) NSString *armedInputName;
@property(nonatomic, copy) NSString *lastError;
@property(nonatomic) NSTask *task;
@property(nonatomic) NSPipe *inputPipe;
@property(nonatomic) NSPipe *outputPipe;
@property(nonatomic) NSPipe *errorPipe;
@property(nonatomic) NSUInteger generation;
@property(nonatomic) dispatch_source_t pollTimer;
@property(nonatomic) NSUInteger pollGeneration;
@property(nonatomic) NSDate *launchDate;
@property(nonatomic) NSDate *nextRetryDate;
@property(nonatomic) NSDate *retryStartedDate;
@property(nonatomic) NSTimeInterval retryDelay;
@property(nonatomic) NSUInteger retryAttempt;
@property(nonatomic) BOOL permissionWait;
@property(nonatomic, copy) NSMutableString *outputBuffer;
@property(nonatomic, copy) NSMutableString *errorBuffer;
@property(nonatomic, copy) NSMutableArray<NSString *> *events;
@end

@interface MIVoiceManager ()
- (instancetype)initWithPreferences:(NSUserDefaults *)preferences;
- (void)armPhysicalResumingOnLaunch:(BOOL)resume;
- (void)pollPhysical;
- (void)launchPhysicalHelper;
- (void)recoverPhysicalHelperWithFault:(NSString *)fault;
- (void)detachPhysicalHelper;
- (NSTimeInterval)physicalRetryDelay;
@end

@implementation MIVoiceManager

- (instancetype)initWithPreferences:(NSUserDefaults *)preferences {
    if ((self = [super init])) {
        _preferences = preferences;
        _state = MIVoiceStopped;
        _mode = MIVoiceModePhysical;
        _events = [NSMutableArray array];
        _outputBuffer = [NSMutableString string];
        _errorBuffer = [NSMutableString string];
        NSDictionary *choice = [preferences dictionaryForKey:MIPhysicalPreference];
        NSString *uid = choice[@"uid"];
        NSString *name = choice[@"name"];
        if ([uid isKindOfClass:NSString.class] && uid.length
                && [name isKindOfClass:NSString.class] && name.length) {
            _selectedInputUID = [uid copy];
            _selectedInputName = [name copy];
            _resumeOnLaunch = choice[@"resume"] == (__bridge id)kCFBooleanTrue;
        }
    }
    return self;
}

- (void)saveInput {
    if (!_selectedInputUID.length || !_selectedInputName.length) return;
    [_preferences setObject:@{@"uid": _selectedInputUID, @"name": _selectedInputName,
                              @"resume": (_resumeOnLaunch && _state == MIVoiceActive) ? @YES : @NO}
                     forKey:MIPhysicalPreference];
}

- (void)selectInput:(NSDictionary<NSString *, NSString *> *)device {
    _selectedInputUID = [device[@"id"] copy];
    _selectedInputName = [device[@"name"] copy];
    _resumeOnLaunch = NO;
    [self saveInput];
}

- (void)addEvent:(NSString *)event {
    NSDateFormatter *formatter = [[NSDateFormatter alloc] init];
    formatter.locale = [NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"];
    formatter.dateFormat = @"HH:mm:ss";
    NSString *row = [NSString stringWithFormat:@"%@ %@", [formatter stringFromDate:[NSDate date]], event];
    @synchronized(self) {
        [_events addObject:row];
        if (_events.count > 80) [_events removeObjectAtIndex:0];
    }
}

- (void)appendData:(NSData *)data buffer:(NSMutableString *)buffer handler:(void (^)(NSString *))handler {
    if (!data.length) return;
    NSString *chunk = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    if (!chunk) return;
    [buffer appendString:chunk];
    NSRange newline;
    while ((newline = [buffer rangeOfString:@"\n"]).location != NSNotFound) {
        NSString *line = [buffer substringToIndex:newline.location];
        [buffer deleteCharactersInRange:NSMakeRange(0, newline.location + 1)];
        handler(line);
    }
}

- (void)writeCommand:(NSString *)command {
    @synchronized(self) {
        NSData *data = [[command stringByAppendingString:@"\n"] dataUsingEncoding:NSUTF8StringEncoding];
        @try {
            [_inputPipe.fileHandleForWriting writeData:data];
        } @catch (NSException *exception) {
            [self failWithMessage:[NSString stringWithFormat:@"The voice helper control pipe closed: %@", exception.reason]];
        }
    }
}

- (void)armPhysicalResumingOnLaunch:(BOOL)resume {
    if (![NSThread isMainThread]) {
        dispatch_async(dispatch_get_main_queue(), ^{ [self armPhysicalResumingOnLaunch:resume]; });
        return;
    }
    if (!_selectedInputUID.length) [self chooseDeviceForInput:YES];
    @synchronized(self) {
        if (_armed) {
            if (resume && !_resumeOnLaunch) {
                _resumeOnLaunch = YES;
                if (_state == MIVoiceActive) [self saveInput];
                [self addEvent:@"resume on launch requested for the armed microphone"];
            }
            return;
        }
        if (!_selectedInputUID.length) return;
        _resumeOnLaunch = resume;
        if (!resume) [self saveInput];
        _mode = MIVoiceModePhysical;
        _armed = YES;
        _armedInputUID = [_selectedInputUID copy];
        _armedInputName = [_selectedInputName copy];
        _state = MIVoiceStarting;
        _muted = YES;
        _muteConfirmed = NO;
        _manualPending = NO;
        _lastError = nil;
        _retryAttempt = 0;
        _nextRetryDate = nil;
        _retryStartedDate = nil;
        _retryDelay = 0;
        _launchDate = nil;
        _permissionWait = NO;
        _generation++;
        _pollGeneration++;
        if (_pollTimer) dispatch_source_cancel(_pollTimer);
        NSUInteger pollGeneration = _pollGeneration;
        __weak MIVoiceManager *weakSelf = self;
        dispatch_source_t timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
        dispatch_source_set_timer(timer, DISPATCH_TIME_NOW,
            (uint64_t)(MIPhysicalPollInterval * NSEC_PER_SEC), (uint64_t)(100 * NSEC_PER_MSEC));
        dispatch_source_set_event_handler(timer, ^{
            MIVoiceManager *strongSelf = weakSelf;
            if (!strongSelf) return;
            @synchronized(strongSelf) {
                if (pollGeneration != strongSelf.pollGeneration || !strongSelf.armed) return;
            }
            [strongSelf pollPhysical];
        });
        _pollTimer = timer;
        dispatch_resume(timer);
        [self addEvent:[NSString stringWithFormat:@"armed physical AirPods Mute for Bluetooth microphone %@ (%@)",
            _armedInputName ?: @"selected microphone", _armedInputUID]];
    }
}

- (void)pollPhysical {
    @synchronized(self) {
        if (!_armed) return;
        if (_task && !_task.isRunning) return;
        AVAudioApplicationRecordPermission permission = AVAudioApplication.sharedInstance.recordPermission;
        if (permission == AVAudioApplicationRecordPermissionGranted) _permissionWait = NO;
        NSDate *now = [NSDate date];
        NSTimeInterval helperElapsed = _launchDate ? [now timeIntervalSinceDate:_launchDate] : 0;
        NSTimeInterval retryElapsed = _retryStartedDate ? [now timeIntervalSinceDate:_retryStartedDate] : 0;
        AudioDeviceID liveDevice = miLiveBluetoothInputForUID(_armedInputUID);
        BOOL chosenPresent = liveDevice != kAudioObjectUnknown;
        if (chosenPresent && !miPhysicalMuteIsSettable(liveDevice)) {
            if (_task.isRunning) {
                [self recoverPhysicalHelperWithFault:@"The selected microphone no longer exposes settable hardware input mute."];
                return;
            }
            if (_state != MIVoiceInputMuteUnavailable) {
                _state = MIVoiceInputMuteUnavailable;
                _lastError = @"The selected Bluetooth microphone is connected but its hardware input mute is not settable; no helper will start.";
                [self addEvent:_lastError];
            }
            return;
        }
        MachiyaVoicePhysicalState control = {0};
        control.armed = _armed;
        control.chosen_uid_present = chosenPresent;
        control.helper_running = _task.isRunning;
        control.helper_ready = _state == MIVoiceActive;
        control.permission_granted = permission == AVAudioApplicationRecordPermissionGranted;
        control.permission_waiting = _permissionWait;
        control.permanent_failure = !control.helper_running && permission == AVAudioApplicationRecordPermissionDenied;
        control.helper_elapsed_ms = helperElapsed > 0 ? (uint64_t)(helperElapsed * 1000.0) : 0;
        control.retry_pending = _retryStartedDate != nil;
        control.retry_elapsed_ms = retryElapsed > 0 ? (uint64_t)(retryElapsed * 1000.0) : 0;
        control.retry_delay_ms = _retryDelay > 0 ? (uint64_t)(_retryDelay * 1000.0) : 0;
        MachiyaVoicePhysicalAction action = machiya_voice_physical_decide(&control);
        switch (action) {
            case MACHIYA_VOICE_PHYSICAL_REQUEST_PERMISSION:
                _permissionWait = YES;
                // The app owns the prompt. Only the armed timer can launch a helper,
                // so a late answer after Stop has no effect on a cancelled session.
                [AVAudioApplication requestRecordPermissionWithCompletionHandler:^(BOOL granted) {
                    (void)granted;
                }];
                __attribute__((fallthrough));
            case MACHIYA_VOICE_PHYSICAL_PERMANENT_FAILURE:
            case MACHIYA_VOICE_PHYSICAL_WAIT_FOR_PERMISSION: {
                NSString *message = permission == AVAudioApplicationRecordPermissionDenied
                    ? @"Allow Machiya in System Settings → Privacy & Security → Microphone."
                    : @"Waiting for the macOS microphone permission prompt.";
                if (_state != MIVoiceWaitingForPermission || ![_lastError isEqualToString:message]) {
                    _state = MIVoiceWaitingForPermission;
                    _lastError = message;
                    [self addEvent:_lastError];
                }
                break;
            }
            case MACHIYA_VOICE_PHYSICAL_WAIT_FOR_UID:
                if (_state != MIVoiceWaitingForDevice) {
                    _state = MIVoiceWaitingForDevice;
                    _lastError = @"The selected Bluetooth microphone is unavailable; waiting for the same UID to return.";
                    [self addEvent:_lastError];
                }
                break;
            case MACHIYA_VOICE_PHYSICAL_WAIT_FOR_BACKOFF:
                _state = MIVoiceRecovering;
                break;
            case MACHIYA_VOICE_PHYSICAL_START:
                [self launchPhysicalHelper];
                break;
            case MACHIYA_VOICE_PHYSICAL_RECOVER_LIVE:
                [self recoverPhysicalHelperWithFault:@"The physical helper did not report READY within 35 seconds."];
                break;
            case MACHIYA_VOICE_PHYSICAL_ABANDON_HELPER:
                [self recoverPhysicalHelperWithFault:@"The selected Bluetooth microphone left the live HAL device list."];
                break;
            default:
                break;
        }
    }
}

- (void)launchPhysicalHelper {
    @synchronized(self) {
        if (!_armed || _task) return;
        AVAudioApplicationRecordPermission permission = AVAudioApplication.sharedInstance.recordPermission;
        if (permission != AVAudioApplicationRecordPermissionGranted) return;
        if (miLiveBluetoothInputForUID(_armedInputUID) == kAudioObjectUnknown) {
            _state = MIVoiceWaitingForDevice;
            return;
        }
        _lastError = nil;
        _state = MIVoiceStarting;
        _launchDate = [NSDate date];
        _nextRetryDate = nil;
        _retryStartedDate = nil;
        _retryDelay = 0;
        _muted = YES;
        _muteConfirmed = NO;
        _manualPending = NO;
        _generation++;
        NSUInteger generation = _generation;
        _outputBuffer = [NSMutableString string];
        _errorBuffer = [NSMutableString string];
        _task = [[NSTask alloc] init];
        _inputPipe = [NSPipe pipe];
        _outputPipe = [NSPipe pipe];
        _errorPipe = [NSPipe pipe];
        _task.executableURL = [NSBundle mainBundle].executableURL;
        _task.standardInput = _inputPipe;
        _task.standardOutput = _outputPipe;
        _task.standardError = _errorPipe;
        NSMutableDictionary *environment = [[[NSProcessInfo processInfo] environment] mutableCopy];
        environment[MIHelperMode] = @"1";
        environment[MIVoiceInputDeviceEnvironment] = _armedInputUID;
        environment[@"MACHIYA_VOICE_PHYSICAL"] = @"1";
        [environment removeObjectForKey:MIVoiceOutputDeviceEnvironment];
        _task.environment = environment;
        __weak MIVoiceManager *weakSelf = self;
        _task.terminationHandler = ^(NSTask *task) {
            dispatch_async(dispatch_get_main_queue(), ^{
                MIVoiceManager *strongSelf = weakSelf;
                if (!strongSelf) return;
                @synchronized(strongSelf) {
                    if (generation != strongSelf.generation) return;
                }
                [strongSelf recoverPhysicalHelperWithFault:[NSString stringWithFormat:@"The physical helper exited unexpectedly (%d).", task.terminationStatus]];
            });
        };
        NSFileHandle *output = _outputPipe.fileHandleForReading;
        output.readabilityHandler = ^(NSFileHandle *handle) {
            NSData *data = [handle availableData];
            if (!data.length) { handle.readabilityHandler = nil; return; }
            dispatch_async(dispatch_get_main_queue(), ^{
                MIVoiceManager *strongSelf = weakSelf;
                if (!strongSelf) return;
                @synchronized(strongSelf) {
                    if (generation != strongSelf.generation) return;
                    [strongSelf appendData:data buffer:strongSelf.outputBuffer handler:^(NSString *line) {
                        [strongSelf handleHelperLine:line generation:generation];
                    }];
                }
            });
        };
        NSFileHandle *errors = _errorPipe.fileHandleForReading;
        errors.readabilityHandler = ^(NSFileHandle *handle) {
            NSData *data = [handle availableData];
            if (!data.length) { handle.readabilityHandler = nil; return; }
            dispatch_async(dispatch_get_main_queue(), ^{
                MIVoiceManager *strongSelf = weakSelf;
                if (!strongSelf) return;
                @synchronized(strongSelf) {
                    if (generation != strongSelf.generation) return;
                    [strongSelf appendData:data buffer:strongSelf.errorBuffer handler:^(NSString *line) {
                        if (line.length) [strongSelf addEvent:[@"helper stderr: " stringByAppendingString:line]];
                    }];
                }
            });
        };
        @try {
            [_task launch];
            [self addEvent:[NSString stringWithFormat:@"starting physical helper on armed Bluetooth microphone %@ (%@)",
                _armedInputName ?: @"selected microphone", _armedInputUID]];
        } @catch (NSException *exception) {
            [self recoverPhysicalHelperWithFault:exception.reason ?: @"Could not launch the physical helper."];
        }
    }
}

- (void)recoverPhysicalHelperWithFault:(NSString *)fault {
    @synchronized(self) {
        if (!_armed || _state == MIVoiceStopping || _state == MIVoiceStopped) return;
        _generation++;
        _launchDate = nil;
        _muted = NO;
        _muteConfirmed = NO;
        _manualPending = NO;
        _lastError = fault ?: @"Physical helper failed.";

        if (_task.isRunning) {
            [_task terminate];
            [_task waitUntilExit];
        }
        [self detachPhysicalHelper];

        AudioDeviceID liveDevice = miLiveBluetoothInputForUID(_armedInputUID);
        if (liveDevice != kAudioObjectUnknown && !miPhysicalMuteIsSettable(liveDevice)) {
            _nextRetryDate = nil;
            _retryStartedDate = nil;
            _retryDelay = 0;
            _retryAttempt = 0;
            _state = MIVoiceInputMuteUnavailable;
            _lastError = @"The selected Bluetooth microphone is connected but its hardware input mute is not settable; no helper will start.";
            [self addEvent:_lastError];
            return;
        }
        AVAudioApplicationRecordPermission permission = AVAudioApplication.sharedInstance.recordPermission;
        if (permission != AVAudioApplicationRecordPermissionGranted) {
            _permissionWait = YES;
            _nextRetryDate = nil;
            _retryStartedDate = nil;
            _retryDelay = 0;
            _state = MIVoiceWaitingForPermission;
            _lastError = permission == AVAudioApplicationRecordPermissionDenied
                ? @"Microphone permission is denied; AirPods Mute is waiting without retrying."
                : @"Microphone permission is pending; AirPods Mute is waiting without retrying.";
            [self addEvent:_lastError];
            return;
        }
        _permissionWait = NO;
        if (liveDevice == kAudioObjectUnknown) {
            _nextRetryDate = nil;
            _retryStartedDate = nil;
            _retryDelay = 0;
            _state = MIVoiceWaitingForDevice;
            _lastError = @"The selected Bluetooth microphone is unavailable; waiting for the same UID to return.";
            [self addEvent:_lastError];
            return;
        }

        NSTimeInterval delay = [self physicalRetryDelay];
        _nextRetryDate = [NSDate dateWithTimeIntervalSinceNow:delay];
        _state = MIVoiceRecovering;
        _lastError = [NSString stringWithFormat:@"%@ Retrying the same UID in %.0f s.", fault ?: @"Physical helper failed.", delay];
        [self addEvent:_lastError];
    }
}

- (void)detachPhysicalHelper {
    _outputPipe.fileHandleForReading.readabilityHandler = nil;
    _errorPipe.fileHandleForReading.readabilityHandler = nil;
    @try { [_inputPipe.fileHandleForWriting closeFile]; } @catch (__unused NSException *exception) {}
    _task = nil;
    _inputPipe = nil;
    _outputPipe = nil;
    _errorPipe = nil;
}

- (NSTimeInterval)physicalRetryDelay {
    NSTimeInterval delay = machiya_voice_physical_retry_delay_ms(
        (uint32_t)MIN(_retryAttempt, (NSUInteger)UINT32_MAX)) / 1000.0;
    _retryDelay = delay;
    _retryStartedDate = [NSDate date];
    _retryAttempt++;
    return delay;
}

- (void)sendManualMuted:(BOOL)muted {
    @synchronized(self) {
        if (_state != MIVoiceActive) {
            [self addEvent:@"manual request rejected: voice input is not active"];
            dispatch_async(dispatch_get_main_queue(), ^{ [self showMessage:@"Wait until AirPods Mute is active before changing its mute state." title:@"Voice Input"]; });
            return;
        }
        _manualPending = YES;
        [self addEvent:[NSString stringWithFormat:@"local UI requested %@ (not a system AirPods gesture)", muted ? @"mute" : @"unmute"]];
        [self writeCommand:muted ? @"MUTE" : @"UNMUTE"];
    }
}

- (void)startPhysical:(BOOL)physical {
    if (physical) {
        [self armPhysicalResumingOnLaunch:NO];
        return;
    }
    @synchronized(self) {
        if (_state == MIVoiceStarting || _state == MIVoiceActive) {
            [self addEvent:@"start rejected: another microphone mode is already active"];
            dispatch_async(dispatch_get_main_queue(), ^{ [self showMessage:@"Stop the active microphone mode before starting the other mode." title:@"Voice Input"]; });
            return;
        }
        if (_state == MIVoiceStopping) return;
        if (!_selectedInputUID.length || (!physical && !_selectedOutputUID.length)) {
            [self addEvent:physical
                ? @"start rejected: no Bluetooth microphone was explicitly selected"
                : @"start rejected: microphone and carrier output were not both explicitly selected"];
            dispatch_async(dispatch_get_main_queue(), ^{
                [self showMessage:physical
                    ? @"Choose a Bluetooth microphone first. Machiya will not substitute the default microphone."
                    : @"Choose both a Bluetooth microphone and a Bluetooth carrier output first. Machiya will not substitute the default microphone or output." title:@"Voice Input"];
            });
            return;
        }
        AudioDeviceID inputDevice = deviceForUID(_selectedInputUID);
        AudioDeviceID outputDevice = physical ? kAudioObjectUnknown : deviceForUID(_selectedOutputUID);
        BOOL inputAvailable = validBluetoothDevice(inputDevice, kAudioDevicePropertyScopeInput);
        BOOL outputAvailable = physical || validBluetoothDevice(outputDevice, kAudioDevicePropertyScopeOutput);
        if (!inputAvailable || !outputAvailable) {
            [self failWithMessage:physical
                ? @"The selected Bluetooth microphone is unavailable or no longer exposes its input stream. Reconnect it, then choose the microphone again."
                : @"The selected Bluetooth microphone or output is unavailable or no longer exposes its required stream. Reconnect it, then choose both roles again."];
            return;
        }
        _mode = physical ? MIVoiceModePhysical : MIVoiceModeVirtual;
        _state = MIVoiceStarting;
        _lastError = nil;
        _muted = YES;
        _muteConfirmed = NO;
        _manualPending = NO;
        _generation++;
        NSUInteger generation = _generation;
        _outputBuffer = [NSMutableString string];
        _errorBuffer = [NSMutableString string];
        _task = [[NSTask alloc] init];
        _inputPipe = [NSPipe pipe];
        _outputPipe = [NSPipe pipe];
        _errorPipe = [NSPipe pipe];
        _task.executableURL = [NSBundle mainBundle].executableURL;
        _task.standardInput = _inputPipe;
        _task.standardOutput = _outputPipe;
        _task.standardError = _errorPipe;
        NSMutableDictionary *environment = [[[NSProcessInfo processInfo] environment] mutableCopy];
        environment[MIHelperMode] = @"1";
        environment[MIVoiceInputDeviceEnvironment] = _selectedInputUID;
        if (physical) {
            environment[@"MACHIYA_VOICE_PHYSICAL"] = @"1";
            [environment removeObjectForKey:MIVoiceOutputDeviceEnvironment];
        } else {
            [environment removeObjectForKey:@"MACHIYA_VOICE_PHYSICAL"];
            environment[MIVoiceOutputDeviceEnvironment] = _selectedOutputUID;
        }
        _task.environment = environment;
        __weak MIVoiceManager *weakSelf = self;
        _task.terminationHandler = ^(NSTask *task) {
            dispatch_async(dispatch_get_main_queue(), ^{
                MIVoiceManager *strongSelf = weakSelf;
                if (!strongSelf) return;
                @synchronized(strongSelf) {
                    if (generation != strongSelf.generation || strongSelf.state == MIVoiceStopping || strongSelf.state == MIVoiceStopped) return;
                    [strongSelf failWithMessage:[NSString stringWithFormat:@"Voice helper exited unexpectedly (%d).", task.terminationStatus]];
                }
            });
        };
        NSFileHandle *output = _outputPipe.fileHandleForReading;
        output.readabilityHandler = ^(NSFileHandle *handle) {
            NSData *data = [handle availableData];
            if (!data.length) { handle.readabilityHandler = nil; return; }
            dispatch_async(dispatch_get_main_queue(), ^{
                MIVoiceManager *strongSelf = weakSelf;
                if (!strongSelf) return;
                @synchronized(strongSelf) {
                    if (generation != strongSelf.generation) return;
                    [strongSelf appendData:data buffer:strongSelf.outputBuffer handler:^(NSString *line) {
                        [strongSelf handleHelperLine:line generation:generation];
                    }];
                }
            });
        };
        NSFileHandle *errors = _errorPipe.fileHandleForReading;
        errors.readabilityHandler = ^(NSFileHandle *handle) {
            NSData *data = [handle availableData];
            if (!data.length) { handle.readabilityHandler = nil; return; }
            dispatch_async(dispatch_get_main_queue(), ^{
                MIVoiceManager *strongSelf = weakSelf;
                if (!strongSelf) return;
                @synchronized(strongSelf) {
                    if (generation != strongSelf.generation) return;
                    [strongSelf appendData:data buffer:strongSelf.errorBuffer handler:^(NSString *line) {
                        if (line.length) [strongSelf addEvent:[@"helper stderr: " stringByAppendingString:line]];
                    }];
                }
            });
        };
        @try {
            [_task launch];
            [self addEvent:physical
                ? [NSString stringWithFormat:@"starting physical mute mode: Bluetooth microphone %@", _selectedInputName]
                : [NSString stringWithFormat:@"starting virtual mode: Bluetooth microphone %@; Bluetooth carrier output %@", _selectedInputName, _selectedOutputName]];
        } @catch (NSException *exception) {
            _state = MIVoiceFailed;
            _lastError = exception.reason ?: @"Could not launch the voice helper.";
            _task = nil;
            [self addEvent:[@"start failed: " stringByAppendingString:_lastError]];
            NSString *error = _lastError;
            dispatch_async(dispatch_get_main_queue(), ^{ [self showMessage:error title:@"Voice Input"]; });
        }
    }
}

- (void)latchMutedFromLine:(NSString *)line {
    @synchronized(self) {
        NSRange range = [line rangeOfString:@"muted="];
        if (range.location != NSNotFound) {
            _muted = [[line substringFromIndex:range.location + range.length] boolValue];
            _muteConfirmed = YES;
        }
    }
}

- (void)handleHelperLine:(NSString *)line generation:(NSUInteger)generation {
    @synchronized(self) {
        if (generation != _generation || _state == MIVoiceStopping || _state == MIVoiceStopped) return;
        if ([line isEqual:@"READY"]) {
            [self writeCommand:@"GO"];
            return;
        }
        if ([line isEqual:@"READY|physical=1"]) {
            _state = MIVoiceActive;
            if (_resumeOnLaunch) [self saveInput];
            _manualPending = NO;
            _lastError = nil;
            _retryAttempt = 0;
            _nextRetryDate = nil;
            _retryStartedDate = nil;
            _retryDelay = 0;
            _launchDate = nil;
            _permissionWait = NO;
            [self addEvent:@"physical hardware mute mode is active for the selected Bluetooth microphone"];
            return;
        }
        if ([line hasPrefix:@"ACK|engines-started|"]) {
            [self latchMutedFromLine:line];
            _state = MIVoiceActive;
            _manualPending = NO;
            [self addEvent:@"topology verified: public tap-only aggregate has an input stream; muted carrier tap is active"];
            [self addEvent:@"both capture and carrier engines acknowledged start; select “Machiya Voice Input” in Codex"];
            return;
        }
        if ([line hasPrefix:@"ACK|engines-restarted|"]) {
            [self latchMutedFromLine:line];
            _state = MIVoiceActive;
            _manualPending = NO;
            [self addEvent:@"Bluetooth topology changed: both engines restarted muted and the public input was revalidated"];
            return;
        }
        if ([line hasPrefix:@"ACK|manual-mute|muted="]) {
            [self latchMutedFromLine:line];
            _manualPending = NO;
            [self addEvent:[NSString stringWithFormat:@"local UI applied through AVAudioApplication: %@", _muted ? @"mute" : @"unmute"]];
            return;
        }
        if ([line hasPrefix:@"ACK|physical-hardware|"]) {
            [self latchMutedFromLine:line];
            _manualPending = NO;
            if ([line containsString:@"confirmed=0"]) {
                [self failWithMessage:@"Physical hardware mute could not be confirmed by CoreAudio readback; the helper was stopped before the unconfirmed change could be assumed safe."];
                return;
            }
            [self addEvent:[@"physical input mute read back from CoreAudio: " stringByAppendingString:line]];
            return;
        }
        if ([line hasPrefix:@"STATUS|physical-request|"] || [line hasPrefix:@"STATUS|physical|"]) {
            if ([line containsString:@"readback=0"]) _muteConfirmed = NO;
            else [self latchMutedFromLine:line];
            if ([line hasPrefix:@"STATUS|physical-request|"]) _manualPending = NO;
            [self addEvent:line];
            return;
        }
        if ([line hasPrefix:@"EVENT|"] && _mode == MIVoiceModePhysical) {
            [self addEvent:line];
            return;
        }
        if ([line hasPrefix:@"EVENT|"]) {
            if ([line containsString:@"source=system-request"]) {
                [self latchMutedFromLine:line];
                [self addEvent:[@"system/AirPods mute request received: " stringByAppendingString:line]];
            } else if ([line containsString:@"source=local-manual"]) {
                [self latchMutedFromLine:line];
                [self addEvent:[@"local manual AVAudioApplication change: " stringByAppendingString:line]];
            } else if ([line containsString:@"source=local-start"]) {
                [self latchMutedFromLine:line];
                [self addEvent:[@"local safe-start mute policy: " stringByAppendingString:line]];
            } else {
                [self latchMutedFromLine:line];
                [self addEvent:line];
            }
            return;
        }
        if ([line hasPrefix:@"DEVICE-LOST|"]) {
            NSString *message = [line substringFromIndex:@"DEVICE-LOST|".length];
            [self failWithMessage:message];
            return;
        }
        if ([line hasPrefix:@"ERROR|"]) {
            [self failWithMessage:[line substringFromIndex:@"ERROR|".length]];
        }
    }
}

- (void)stopForQuit:(BOOL)quitting {
    @synchronized(self) {
        if (!quitting && _resumeOnLaunch) {
            _resumeOnLaunch = NO;
            [self saveInput];
        }
        if (_state == MIVoiceStopping) return;
        if (_state == MIVoiceStopped && !_armed && !_task) {
            _pollGeneration++;
            if (_pollTimer) dispatch_source_cancel(_pollTimer);
            _pollTimer = nil;
            return;
        }
        BOOL physical = _mode == MIVoiceModePhysical;
        NSString *targetUID = _armedInputUID.length ? _armedInputUID : _selectedInputUID;
        BOOL liveHelper = NO;
        if (physical) {
            MachiyaVoicePhysicalState stopping = {0};
            stopping.armed = _armed;
            stopping.stop_requested = true;
            stopping.chosen_uid_present = miLiveBluetoothInputForUID(targetUID) != kAudioObjectUnknown;
            stopping.helper_running = _task.isRunning;
            liveHelper = machiya_voice_physical_decide(&stopping) == MACHIYA_VOICE_PHYSICAL_STOP_WITH_RESTORE;
        }
        _armed = NO;
        _state = MIVoiceStopping;
        _generation++;
        _pollGeneration++;
        if (_pollTimer) dispatch_source_cancel(_pollTimer);
        _pollTimer = nil;
        _nextRetryDate = nil;
        _retryStartedDate = nil;
        _retryDelay = 0;
        _launchDate = nil;
        _permissionWait = NO;
        _muted = NO;
        _muteConfirmed = NO;
        _manualPending = NO;
        [self addEvent:physical
            ? @"stop requested; physical recovery is cancelled and STOP is sent only while the owned UID remains live"
            : @"stop requested; helper output is stopped before the mute tap is removed"];
        if (_task && _task.isRunning) {
            if (physical) {
                if (liveHelper) {
                    NSData *data = [(quitting ? @"QUIT\n" : @"STOP\n") dataUsingEncoding:NSUTF8StringEncoding];
                    NSFileHandle *input = _inputPipe.fileHandleForWriting;
                    if (input) @try { [input writeData:data]; } @catch (__unused NSException *exception) {}
                    for (NSUInteger attempt = 0; attempt < 50 && _task.isRunning; attempt++)
                        [NSThread sleepForTimeInterval:0.02];
                }
            } else {
                [self writeCommand:@"STOP"];
                for (NSUInteger attempt = 0; attempt < 50 && _task.isRunning; attempt++)
                    [NSThread sleepForTimeInterval:0.02];
            }
            if (_task.isRunning) {
                [_task terminate];
                [_task waitUntilExit];
            }
        }
        [self detachPhysicalHelper];
        _armedInputUID = nil;
        _armedInputName = nil;
        _lastError = nil;
        _state = MIVoiceStopped;
        [self addEvent:physical
            ? @"stopped; physical capture closed with no fallback or external-mute overwrite"
            : @"stopped and silent; public input removed"];
    }
}

- (void)failWithMessage:(NSString *)message {
    @synchronized(self) {
        if (_state == MIVoiceStopping || _state == MIVoiceStopped) return;
        if (_mode == MIVoiceModePhysical && _armed) {
            [self recoverPhysicalHelperWithFault:message];
            return;
        }
        _lastError = message ?: @"Voice input failed.";
        _state = MIVoiceFailed;
        _generation++;
        _muted = NO;
        _muteConfirmed = NO;
        _manualPending = NO;
        if (_task && _task.isRunning) {
            if (_mode == MIVoiceModePhysical) {
                NSData *data = [@"STOP\n" dataUsingEncoding:NSUTF8StringEncoding];
                NSFileHandle *input = _inputPipe.fileHandleForWriting;
                if (input) @try { [input writeData:data]; } @catch (__unused NSException *exception) {}
                for (NSUInteger attempt = 0; attempt < 50 && _task.isRunning; attempt++)
                    [NSThread sleepForTimeInterval:0.02];
            }
            [_task terminate];
            [_task waitUntilExit];
        }
        [self addEvent:[@"failed safely: " stringByAppendingString:_lastError]];
        NSString *error = _lastError;
        dispatch_async(dispatch_get_main_queue(), ^{ [self showMessage:error title:@"Voice Input"]; });
    }
}

- (BOOL)selectionsAreLocked {
    @synchronized(self) {
        return _armed || _state == MIVoiceStarting || _state == MIVoiceActive || _state == MIVoiceStopping
            || _state == MIVoiceWaitingForDevice || _state == MIVoiceWaitingForPermission
            || _state == MIVoiceRecovering;
    }
}

- (void)chooseDeviceForInput:(BOOL)forInput {
    if ([self selectionsAreLocked]) {
        [self showMessage:forInput
            ? @"Stop AirPods Mute before changing the selected microphone. Active selections stay locked."
            : @"Stop Voice Input before changing the selected carrier output. Active selections stay locked." title:@"Voice Input"];
        return;
    }
    NSArray<NSDictionary<NSString *, NSString *> *> *devices = eligibleBluetoothDevices(forInput);
    if (!devices.count) {
        NSString *direction = forInput ? @"microphone input" : @"carrier output";
        [self showMessage:forInput
            ? @"No connected Bluetooth microphone was found. Machiya did not use the default microphone."
            : [NSString stringWithFormat:@"No connected Bluetooth device with %@ was found. Machiya did not use a default device or require the device name to contain “AirPods.”", direction] title:@"Voice Input"];
        return;
    }
    NSString *role = forInput ? @"microphone" : @"carrier output";
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = forInput ? @"Choose a Bluetooth microphone" : [NSString stringWithFormat:@"Choose explicit Bluetooth %@", role];
    alert.informativeText = forInput
        ? @"Choose the microphone whose hardware mute AirPods gestures should control. Machiya checks its stable UID and does not substitute the default microphone."
        : @"Bluetooth headsets can expose input and output as separate device IDs. Select the output explicitly; no default device or name-based substitution is used.";
    [alert addButtonWithTitle:forInput ? @"Use Selected Microphone" : @"Use Selected Output"];
    [alert addButtonWithTitle:@"Cancel"];
    NSPopUpButton *popup = [[NSPopUpButton alloc] initWithFrame:NSMakeRect(0, 0, 340, 28) pullsDown:NO];
    for (NSDictionary *device in devices) {
        [popup addItemWithTitle:[NSString stringWithFormat:@"%@ — %@", device[@"name"], device[@"id"]]];
        if (forInput && [device[@"id"] isEqualToString:_selectedInputUID])
            [popup selectItemAtIndex:popup.numberOfItems - 1];
    }
    alert.accessoryView = popup;
    if ([alert runModal] != NSAlertFirstButtonReturn) return;
    NSDictionary *chosen = devices[MAX(0, popup.indexOfSelectedItem)];
    BOOL committed = NO;
    @synchronized(self) {
        if (![self selectionsAreLocked]) {
            if (forInput) {
                [self selectInput:chosen];
            } else {
                _selectedOutputUID = chosen[@"id"];
                _selectedOutputName = chosen[@"name"];
            }
            [self addEvent:[NSString stringWithFormat:@"explicitly selected Bluetooth %@: %@ (%@)", role, chosen[@"name"], chosen[@"id"]]];
            committed = YES;
        }
    }
    if (!committed) {
        [self showMessage:forInput
            ? @"AirPods Mute was started while the selection dialog was open. Stop it before changing the selected microphone."
            : @"Voice Input was started while the selection dialog was open. Stop it before changing the selected carrier output." title:@"Voice Input"];
    }
}

- (void)showMessage:(NSString *)message title:(NSString *)title {
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = title;
    alert.informativeText = message;
    [alert addButtonWithTitle:@"OK"];
    [alert runModal];
}

@end

static MIVoiceManager *gManager;

static void ensureManager(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        gManager = [[MIVoiceManager alloc] initWithPreferences:NSUserDefaults.standardUserDefaults];
    });
}

void mi_voice_resume_if_enabled(void) {
    ensureManager();
    // Never open a permission prompt during startup, including after a privacy reset.
    if (!gManager.resumeOnLaunch) return;
    if (AVAudioApplication.sharedInstance.recordPermission == AVAudioApplicationRecordPermissionGranted) {
        [gManager armPhysicalResumingOnLaunch:YES];
    } else {
        gManager.lastError = @"Start AirPods Mute to check microphone permission.";
    }
}

void mi_voice_select_input(void) { ensureManager(); [gManager chooseDeviceForInput:YES]; }
void mi_voice_select_output(void) { ensureManager(); [gManager chooseDeviceForInput:NO]; }
void mi_voice_start_physical(void) { ensureManager(); [gManager startPhysical:YES]; }
void mi_voice_start_and_resume(void) { ensureManager(); [gManager armPhysicalResumingOnLaunch:YES]; }
void mi_voice_start_virtual(void) { ensureManager(); [gManager startPhysical:NO]; }
void mi_voice_stop(void) { ensureManager(); [gManager stopForQuit:NO]; }
void mi_voice_mute(void) { ensureManager(); [gManager sendManualMuted:YES]; }
void mi_voice_unmute(void) { ensureManager(); [gManager sendManualMuted:NO]; }

void mi_voice_shutdown(void) {
    ensureManager();
    [gManager stopForQuit:YES];
}

static char *copyString(NSString *value) {
    const char *utf8 = (value ?: @"").UTF8String;
    return strdup(utf8 ?: "");
}

char *mi_voice_status(void) {
    ensureManager();
    @synchronized(gManager) {
        BOOL physical = gManager.mode == MIVoiceModePhysical;
        NSString *input = gManager.selectedInputName.length ? gManager.selectedInputName : @"no microphone selected";
        NSString *output = gManager.selectedOutputName.length ? gManager.selectedOutputName : @"no carrier output selected";
        NSString *mute = muteStateName(gManager.state == MIVoiceActive && gManager.muteConfirmed, gManager.muted);
        NSString *state = stateName(gManager.state);
        if (physical && gManager.resumeOnLaunch)
            state = [state stringByAppendingString:@" · resume on launch"];
        if (gManager.manualPending) state = [state stringByAppendingString:@" (manual request pending)"];
        if (gManager.lastError.length && gManager.state != MIVoiceActive)
            state = [state stringByAppendingFormat:@" · %@", gManager.lastError];
        return copyString(physical
            ? [NSString stringWithFormat:@"%@ · physical mode · mic: %@ · %@", state, input, mute]
            : [NSString stringWithFormat:@"%@ · virtual mode · mic: %@ · output: %@ · %@", state, input, output, mute]);
    }
}

char *mi_voice_diagnostics(void) {
    ensureManager();
    @synchronized(gManager) {
        BOOL physical = gManager.mode == MIVoiceModePhysical;
        NSMutableString *text = [NSMutableString string];
        NSString *outputName = physical ? @"not required in physical mode" : (gManager.selectedOutputName ?: @"none");
        NSString *outputUID = physical ? @"not required" : (gManager.selectedOutputUID ?: @"none");
        NSString *published = physical ? @"not used; hardware mute only" : (gManager.state == MIVoiceActive ? MIInputName : @"not published");
        [text appendFormat:@"State: %@\nMode: %@\nSelected Bluetooth microphone: %@ (%@)\nSelected Bluetooth carrier output: %@ (%@)\nMute state: %@\nPublished input: %@\n",
            stateName(gManager.state), modeName(gManager.mode), gManager.selectedInputName ?: @"none",
            gManager.selectedInputUID ?: @"none", outputName, outputUID,
            muteStateName(gManager.state == MIVoiceActive && gManager.muteConfirmed, gManager.muted), published];
        if (physical) {
            [text appendString:@"\nSafety:\n"
                @"- Physical mode mutes only the selected Bluetooth microphone's input endpoint. It checks the stable UID before every write and reads the hardware value back.\n"
                @"- A temporary capture session on the explicitly selected UID discards samples and never records, saves, or sends audio.\n"
                @"- Only CoreAudio readback confirms hardware mute. App notifications describe the application state. No virtual input or playback path is created.\n"
                @"- Stop can restore the previous state of the selected microphone. Quitting or disconnecting leaves mute untouched.\n"
                @"- Audio stays in memory; nothing is recorded, saved, or sent over the network.\n\n"];
        } else {
            [text appendString:@"\nSafety:\n"
                @"- CoreAudio process tap belongs only to the Machiya helper and uses CATapMuted; tap/aggregate membership, input streams, and public visibility are revalidated before engines start.\n"
                @"- The public aggregate contains only that tap; no subdevice or speaker output is added.\n"
                @"- The helper selects the chosen Bluetooth microphone and carrier output by their explicit stable UIDs. Separate device IDs and renamed devices are supported; there is no name test or default-device fallback.\n"
                @"- Manual mute and unmute call AVAudioApplication.setInputMuted, keeping the next stem gesture synchronized. Start and topology rebinds are muted and read the actual AVAudioApplication state before activation.\n"
                @"- A fail-closed render guard silences output as soon as any topology or configuration notification arrives.\n"
                @"- Audio stays in memory; nothing is recorded, saved, or sent over the network.\n\n"];
        }
        if (gManager.lastError.length) [text appendFormat:@"Last error: %@\n\n", gManager.lastError];
        [text appendString:@"Event log (system requests are distinct from local UI actions):\n"];
        if (!gManager.events.count) [text appendString:@"(no events yet)"];
        for (NSString *event in gManager.events) [text appendFormat:@"%@\n", event];
        return copyString(text);
    }
}

void mi_voice_show_diagnostics(void) {
    char *diagnostics = mi_voice_diagnostics();
    NSString *message = [NSString stringWithUTF8String:diagnostics];
    free(diagnostics);
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = @"Voice Input Diagnostics";
    alert.informativeText = message;
    [alert addButtonWithTitle:@"Close"];
    [alert runModal];
}

void mi_voice_free(char *value) { free(value); }
