#import <Foundation/Foundation.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <Security/Security.h>
#include <assert.h>

// Test the native registration protocol with an in-memory Keychain boundary.
// This never reads or writes items in the logged-in user's actual Keychain.
static NSMutableDictionary<NSString *, NSData *> *items;
static NSMutableSet<NSString *> *blockedReads;
static NSMutableSet<NSString *> *blockedRemovals;
static Boolean interactionAllowed;
static NSData *concurrentRegistration;
static NSUInteger legacyPasswordReads;
static NSString *const canonical = @"com.wandeber.machiya.telegram-registration";
static NSString *const legacy = @"com.wandeber.agent-control.telegram-registration";
static NSString *const alternate = @"com.wandeber.agent-control.telegram-registration.v2";
static NSString *const fixtureAccount = @"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

static NSDictionary *project(NSString *apiId) {
    return @{@"apiId": apiId, @"apiHash": @"0123456789abcdef0123456789abcdef"};
}

static NSData *encodedProject(NSString *apiId) {
    return [NSJSONSerialization dataWithJSONObject:project(apiId) options:0 error:nil];
}

static NSString *serviceFromQuery(CFDictionaryRef raw) {
    NSDictionary *query = (__bridge NSDictionary *)raw;
    assert([query[(__bridge id)kSecAttrAccount] isEqual:fixtureAccount]);
    return query[(__bridge id)kSecAttrService];
}

static OSStatus fakeCopyMatching(CFDictionaryRef raw, CFTypeRef *result) {
    NSDictionary *query = (__bridge NSDictionary *)raw;
    NSString *service = serviceFromQuery(raw);
    NSData *data = items[service];
    if (!data) return errSecItemNotFound;
    if ([query[(__bridge id)kSecReturnAttributes] boolValue]) {
        assert(!interactionAllowed);
        *result = CFBridgingRetain(@{});
        return errSecSuccess;
    }
    assert([query[(__bridge id)kSecReturnData] boolValue]);
    if (![service isEqual:canonical]) {
        assert(interactionAllowed);
        legacyPasswordReads++;
    }
    if ([blockedReads containsObject:service]) return errSecAuthFailed;
    *result = CFBridgingRetain(data);
    return errSecSuccess;
}

static OSStatus fakeAdd(CFDictionaryRef raw, CFTypeRef *result) {
    (void)result;
    NSString *service = serviceFromQuery(raw);
    assert([service isEqual:canonical]);
    if (concurrentRegistration) {
        items[service] = concurrentRegistration;
        concurrentRegistration = nil;
        return errSecDuplicateItem;
    }
    if (items[service]) return errSecDuplicateItem;
    items[service] = ((__bridge NSDictionary *)raw)[(__bridge id)kSecValueData];
    return errSecSuccess;
}

static OSStatus fakeDelete(CFDictionaryRef raw) {
    NSString *service = serviceFromQuery(raw);
    if ([blockedRemovals containsObject:service]) return errSecAuthFailed;
    if (!items[service]) return errSecItemNotFound;
    [items removeObjectForKey:service];
    return errSecSuccess;
}

static OSStatus fakeGetInteraction(Boolean *allowed) { *allowed = interactionAllowed; return errSecSuccess; }
static OSStatus fakeSetInteraction(Boolean allowed) { interactionAllowed = allowed; return errSecSuccess; }

#define SecItemCopyMatching fakeCopyMatching
#define SecItemAdd fakeAdd
#define SecItemDelete fakeDelete
#define SecKeychainGetUserInteractionAllowed fakeGetInteraction
#define SecKeychainSetUserInteractionAllowed fakeSetInteraction
#include "../src-tauri/src/telegram-keychain.m"

static void reset(void) {
    items = [NSMutableDictionary dictionary];
    blockedReads = [NSMutableSet set];
    blockedRemovals = [NSMutableSet set];
    interactionAllowed = NO;
    concurrentRegistration = nil;
    legacyPasswordReads = 0;
}

static NSDictionary *request(NSString *operation, NSDictionary *value) {
    NSMutableDictionary *input = [@{@"account": fixtureAccount, @"operation": operation} mutableCopy];
    if (value) input[@"project"] = value;
    NSData *data = [NSJSONSerialization dataWithJSONObject:input options:0 error:nil];
    NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    char *result = ac_telegram_registration(json.UTF8String);
    assert(!interactionAllowed);
    if (!result) return nil;
    NSDictionary *decoded = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:result length:strlen(result)] options:0 error:nil];
    ac_free_telegram_registration(result);
    return decoded;
}

int main(void) {
    @autoreleasepool {
        // A fresh user creates the canonical item and never uses the old names.
        reset();
        assert(request(@"read", nil)[@"project"] == NSNull.null);
        assert([request(@"write", project(@"100"))[@"ok"] boolValue]);
        assert(items.count == 1 && items[canonical]);
        assert([request(@"read", nil)[@"project"] isEqual:project(@"100")]);

        // Prefer the deployed legacy registration, even when both old items
        // exist with different values. Preserve both until explicit removal.
        reset();
        items[legacy] = encodedProject(@"101");
        items[alternate] = encodedProject(@"102");
        assert([request(@"read", nil)[@"authorizationRequired"] boolValue]);
        assert(!items[canonical] && legacyPasswordReads == 0);
        assert([request(@"authorize", nil)[@"project"] isEqual:project(@"101")]);
        assert([items[canonical] isEqualToData:items[legacy]]);
        assert([items[alternate] isEqualToData:encodedProject(@"102")]);
        assert([request(@"read", nil)[@"project"] isEqual:project(@"101")]);
        assert(legacyPasswordReads == 1);
        assert([request(@"remove", nil)[@"ok"] boolValue]);
        assert(items.count == 0 && request(@"read", nil)[@"project"] == NSNull.null);

        // The alternate legacy service is supported when the deployed one is absent.
        reset();
        items[alternate] = encodedProject(@"103");
        assert([request(@"read", nil)[@"authorizationRequired"] boolValue]);
        assert([request(@"authorize", nil)[@"project"] isEqual:project(@"103")]);
        assert([items[canonical] isEqualToData:items[alternate]]);

        // Denial must never create a new item from a different legacy source.
        reset();
        items[legacy] = encodedProject(@"104");
        items[alternate] = encodedProject(@"105");
        [blockedReads addObject:legacy];
        assert([request(@"authorize", nil)[@"authorizationRequired"] boolValue]);
        assert(!items[canonical] && legacyPasswordReads == 1);

        // A conflicting canonical item from another process is not overwritten.
        reset();
        items[legacy] = encodedProject(@"106");
        concurrentRegistration = encodedProject(@"107");
        assert(request(@"authorize", nil) == nil);
        assert([items[canonical] isEqualToData:encodedProject(@"107")]);
        assert([items[legacy] isEqualToData:encodedProject(@"106")]);

        // Do not report a migration complete if its new item cannot be reopened.
        reset();
        items[legacy] = encodedProject(@"108");
        [blockedReads addObject:canonical];
        assert([request(@"authorize", nil)[@"authorizationRequired"] boolValue]);
        assert([items[legacy] isEqualToData:encodedProject(@"108")]);
        [blockedReads removeObject:canonical];
        assert([request(@"read", nil)[@"project"] isEqual:project(@"108")]);

        // Clearing the active registration must not resurrect old data on read.
        [blockedRemovals addObject:legacy];
        assert([request(@"remove", nil)[@"authorizationRequired"] boolValue]);
        assert([request(@"read", nil)[@"project"] isEqual:project(@"108")]);
    }
    return 0;
}
