//go:build darwin && !ios && !purego

package main

/*
#cgo LDFLAGS: -framework CoreText -framework Foundation
#include <stdlib.h>

char *clowderCopySystemFontsJSON(void);
*/
import "C"

import (
	"encoding/json"
	"errors"
	"unsafe"
)

func supportsSystemFontsPlatform() bool { return true }

func enumerateSystemFontsNative() ([]desktopFontFamily, bool, error) {
	rawC := C.clowderCopySystemFontsJSON()
	if rawC == nil {
		return nil, true, errors.New("CoreText font enumeration failed")
	}
	defer C.free(unsafe.Pointer(rawC))

	var fonts []desktopFontFamily
	if err := json.Unmarshal([]byte(C.GoString(rawC)), &fonts); err != nil {
		return nil, true, err
	}
	return fonts, true, nil
}
