//go:build darwin && !ios && !purego

#import <CoreText/CoreText.h>
#import <Foundation/Foundation.h>
#include <stdlib.h>
#include <string.h>

static BOOL clowderDescriptorIsMonospace(CTFontDescriptorRef desc) {
    CFDictionaryRef traits = (CFDictionaryRef)CTFontDescriptorCopyAttribute(desc, kCTFontTraitsAttribute);
    if (!traits) {
        return NO;
    }
    BOOL mono = NO;
    CFTypeRef symRef = CFDictionaryGetValue(traits, kCTFontSymbolicTrait);
    if (symRef && CFGetTypeID(symRef) == CFNumberGetTypeID()) {
        uint32_t sym = 0;
        if (CFNumberGetValue((CFNumberRef)symRef, kCFNumberSInt32Type, &sym)) {
            mono = (sym & kCTFontTraitMonoSpace) != 0;
        }
    }
    CFRelease(traits);
    return mono;
}

char *clowderCopySystemFontsJSON(void) {
    @autoreleasepool {
        CTFontCollectionRef collection = CTFontCollectionCreateFromAvailableFonts(NULL);
        if (!collection) {
            return NULL;
        }
        CFArrayRef descriptors = CTFontCollectionCreateMatchingFontDescriptors(collection);
        CFRelease(collection);
        if (!descriptors) {
            return strdup("[]");
        }

        NSMutableDictionary<NSString *, NSMutableDictionary *> *byKey = [NSMutableDictionary dictionary];
        CFIndex count = CFArrayGetCount(descriptors);
        for (CFIndex i = 0; i < count; i++) {
            CTFontDescriptorRef desc = (CTFontDescriptorRef)CFArrayGetValueAtIndex(descriptors, i);
            if (!desc) {
                continue;
            }
            CFStringRef familyRef = (CFStringRef)CTFontDescriptorCopyAttribute(desc, kCTFontFamilyNameAttribute);
            if (!familyRef) {
                continue;
            }
            NSString *family = [(__bridge NSString *)familyRef stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
            CFRelease(familyRef);
            if (family.length == 0 || [family hasPrefix:@"."] || [family hasPrefix:@"@"]) {
                continue;
            }

            NSString *display = @"";
            CFStringRef localizedRef = (CFStringRef)CTFontDescriptorCopyLocalizedAttribute(desc, kCTFontFamilyNameAttribute, NULL);
            if (localizedRef) {
                NSString *loc = [(__bridge NSString *)localizedRef stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
                CFRelease(localizedRef);
                if (loc.length > 0 && ![loc hasPrefix:@"."] && ![loc hasPrefix:@"@"] && [loc caseInsensitiveCompare:family] != NSOrderedSame) {
                    display = loc;
                }
            }

            BOOL mono = clowderDescriptorIsMonospace(desc);
            NSString *key = family.lowercaseString;
            NSMutableDictionary *existing = byKey[key];
            if (existing) {
                if (mono) {
                    existing[@"monospace"] = @YES;
                }
                if (((NSString *)existing[@"displayName"]).length == 0 && display.length > 0) {
                    existing[@"displayName"] = display;
                }
                continue;
            }
            NSMutableDictionary *entry = [NSMutableDictionary dictionaryWithObjectsAndKeys:
                family, @"family",
                display, @"displayName",
                @(mono), @"monospace",
                nil];
            byKey[key] = entry;
        }
        CFRelease(descriptors);

        NSData *jsonData = [NSJSONSerialization dataWithJSONObject:byKey.allValues options:0 error:NULL];
        if (!jsonData) {
            return NULL;
        }
        char *out = (char *)malloc(jsonData.length + 1);
        if (!out) {
            return NULL;
        }
        memcpy(out, jsonData.bytes, jsonData.length);
        out[jsonData.length] = '\0';
        return out;
    }
}
