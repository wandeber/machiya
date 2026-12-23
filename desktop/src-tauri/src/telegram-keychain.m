#import <Foundation/Foundation.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <Security/Security.h>

static NSString *const registrationService = @"com.wandeber.machiya.telegram-registration";
static NSString *const legacyRegistrationService = @"com.wandeber.agent-control.telegram-registration";
static NSString *const alternateRegistrationService = @"com.wandeber.agent-control.telegram-registration.v2";

static BOOL matches(id value, NSString *pattern) {
    if (![value isKindOfClass:NSString.class] || [value length] > 64) return NO;
    NSRange match = [value rangeOfString:pattern options:NSRegularExpressionSearch];
    return match.location == 0 && match.length == [value length];
}

static char *keychainFailure(OSStatus status) {
    if (status == errSecInteractionNotAllowed || status == errSecAuthFailed ||
        status == errSecUserCanceled || status == errSecNoAccessForItem) {
        return strdup("{\"ok\":false,\"authorizationRequired\":true}");
    }
    return NULL;
}

static OSStatus keychainOperation(NSDictionary *query, NSString *operation, BOOL interactive, CFTypeRef *result) {
    // This item lives in the file-based Keychain. Its legacy ACL can show UI
    // even with a noninteractive LAContext. The native supervisor serializes these operations.
    Boolean previous;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    OSStatus status = SecKeychainGetUserInteractionAllowed(&previous);
    if (status != errSecSuccess) return status;
    if (previous != interactive) {
        status = SecKeychainSetUserInteractionAllowed(interactive);
        if (status != errSecSuccess) return status;
    }
    if ([operation isEqual:@"write"]) status = SecItemAdd((__bridge CFDictionaryRef)query, NULL);
    else if ([operation isEqual:@"remove"]) status = SecItemDelete((__bridge CFDictionaryRef)query);
    else status = SecItemCopyMatching((__bridge CFDictionaryRef)query, result);
    if (previous != interactive) SecKeychainSetUserInteractionAllowed(previous);
#pragma clang diagnostic pop
    return status;
}

static NSMutableDictionary *registrationQuery(NSString *service, NSString *account, BOOL interactive) {
    NSMutableDictionary *query = [@{
        (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService: service,
        (__bridge id)kSecAttrAccount: account
    } mutableCopy];
    if (!interactive) {
        LAContext *context = [[LAContext alloc] init];
        context.interactionNotAllowed = YES;
        query[(__bridge id)kSecUseAuthenticationContext] = context;
    }
    return query;
}

static OSStatus readRegistration(NSString *service, NSString *account, BOOL interactive, NSData **stored) {
    NSMutableDictionary *query = registrationQuery(service, account, interactive);
    query[(__bridge id)kSecReturnData] = @YES;
    CFTypeRef data = NULL;
    OSStatus status = keychainOperation(query, @"read", interactive, &data);
    *stored = CFBridgingRelease(data);
    return status;
}

static OSStatus writeRegistration(NSString *account, NSData *data, BOOL interactive) {
    NSMutableDictionary *query = registrationQuery(registrationService, account, interactive);
    query[(__bridge id)kSecValueData] = data;
    query[(__bridge id)kSecAttrLabel] = @"Machiya Telegram registration";
    return keychainOperation(query, @"write", interactive, NULL);
}

static BOOL validProject(id project) {
    return [project isKindOfClass:NSDictionary.class] && [project count] == 2 &&
        matches(project[@"apiId"], @"[1-9][0-9]{0,9}") && matches(project[@"apiHash"], @"[a-fA-F0-9]{32}");
}

static char *projectResult(NSDictionary *project) {
    NSData *result = [NSJSONSerialization dataWithJSONObject:@{@"ok": @YES, @"project": project} options:0 error:nil];
    NSString *json = [[NSString alloc] initWithData:result encoding:NSUTF8StringEncoding];
    return json ? strdup(json.UTF8String) : NULL;
}

static OSStatus promoteRegistration(NSString *account, NSData *stored) {
    // The user explicitly requested Keychain authorization. Keep the existing
    // registration as rollback data, and verify the new item without prompting
    // so the normal startup path can use it again.
    OSStatus status = writeRegistration(account, stored, YES);
    if (status != errSecSuccess && status != errSecDuplicateItem) return status;
    NSData *copy = nil;
    status = readRegistration(registrationService, account, NO, &copy);
    if (status != errSecSuccess) return status;
    return [copy isEqualToData:stored] ? errSecSuccess : errSecDuplicateItem;
}

char *ac_telegram_registration(const char *input) {
    @autoreleasepool {
        NSDictionary *request = [NSJSONSerialization JSONObjectWithData:
            [NSData dataWithBytes:input length:strlen(input)] options:0 error:nil];
        if (![request isKindOfClass:NSDictionary.class] || !matches(request[@"account"], @"[a-f0-9]{64}")) return NULL;

        NSString *account = request[@"account"];
        NSString *operation = request[@"operation"];
        BOOL interactive = [operation isEqual:@"authorize"];

        if ([operation isEqual:@"read"] || interactive) {
            NSData *stored = nil;
            OSStatus status = readRegistration(registrationService, account, interactive, &stored);
            BOOL legacy = status == errSecItemNotFound;
            if (legacy) {
                // The deployed predecessor uses the unsuffixed service. An
                // alternate item from a newer legacy build is only a fallback
                // when the original is absent; never bypass a denied read.
                for (NSString *service in @[legacyRegistrationService, alternateRegistrationService]) {
                    if (interactive) {
                        status = readRegistration(service, account, YES, &stored);
                    } else {
                        NSMutableDictionary *query = registrationQuery(service, account, NO);
                        query[(__bridge id)kSecReturnAttributes] = @YES;
                        CFTypeRef attributes = NULL;
                        status = keychainOperation(query, @"read", NO, &attributes);
                        if (attributes) CFRelease(attributes);
                        if (status == errSecSuccess) {
                            // Do not copy or disclose legacy registration data
                            // until the user chooses the existing authorize action.
                            return keychainFailure(errSecInteractionNotAllowed);
                        }
                    }
                    if (status != errSecItemNotFound) break;
                }
            }
            if (status == errSecItemNotFound) return strdup("{\"ok\":true,\"project\":null}");
            if (status != errSecSuccess) return keychainFailure(status);
            if (![stored isKindOfClass:NSData.class] || stored.length > 256) return NULL;
            id project = [NSJSONSerialization JSONObjectWithData:stored options:0 error:nil];
            if (!validProject(project)) return NULL;
            if (legacy) {
                status = promoteRegistration(account, stored);
                if (status != errSecSuccess) return keychainFailure(status);
            }
            return projectResult(project);
        }

        if ([operation isEqual:@"write"]) {
            id project = request[@"project"];
            if (!validProject(project)) return NULL;
            NSData *data = [NSJSONSerialization dataWithJSONObject:@{@"apiId": project[@"apiId"], @"apiHash": project[@"apiHash"]}
                options:0 error:nil];
            if (!data) return NULL;
            OSStatus status = writeRegistration(account, data, NO);
            return status == errSecSuccess ? strdup("{\"ok\":true}") : keychainFailure(status);
        }

        if ([operation isEqual:@"remove"]) {
            // Only explicit removal retires the rollback items. Remove them
            // first so an interrupted removal cannot reopen a legacy registration.
            for (NSString *service in @[legacyRegistrationService, alternateRegistrationService, registrationService]) {
                OSStatus status = keychainOperation(registrationQuery(service, account, NO), operation, NO, NULL);
                if (status != errSecSuccess && status != errSecItemNotFound) return keychainFailure(status);
            }
            return strdup("{\"ok\":true}");
        }
        return NULL;
    }
}

void ac_free_telegram_registration(char *result) {
    free(result);
}
