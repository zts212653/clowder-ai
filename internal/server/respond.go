package server

import (
	"net/http"

	"github.com/meow-club/clowder-ai-air/internal/server/httpx"
)

const (
	defaultJSONBodyLimitBytes = httpx.DefaultJSONBodyLimitBytes
	largeJSONBodyLimitBytes   = httpx.LargeJSONBodyLimitBytes
	statusClientClosedRequest = httpx.StatusClientClosedRequest
)

func decodeJSON(r *http.Request, dst any) error { return httpx.DecodeJSON(r, dst) }
func decodeJSONWithLimit(r *http.Request, dst any, limit int64) error {
	return httpx.DecodeJSONWithLimit(r, dst, limit)
}
func decodeStrictJSON(r *http.Request, dst any) error { return httpx.DecodeStrictJSON(r, dst) }
func decodeStrictJSONWithLimit(r *http.Request, dst any, limit int64) error {
	return httpx.DecodeStrictJSONWithLimit(r, dst, limit)
}
func decodeOptionalJSON(r *http.Request, dst any) error { return httpx.DecodeOptionalJSON(r, dst) }
func decodeOptionalJSONWithLimit(r *http.Request, dst any, limit int64) error {
	return httpx.DecodeOptionalJSONWithLimit(r, dst, limit)
}
func isRequestBodyTooLarge(err error) (*http.MaxBytesError, bool) {
	return httpx.IsRequestBodyTooLarge(err)
}
func writeDecodeErr(w http.ResponseWriter, err error, fallback string) {
	httpx.WriteDecodeErr(w, err, fallback)
}
func writeJSON(w http.ResponseWriter, status int, v any) { httpx.WriteJSON(w, status, v) }
func resolveErrResponse(status int, err error) (int, string) {
	return httpx.ResolveErrResponse(status, err)
}
func writeErr(w http.ResponseWriter, status int, err error) { httpx.WriteErr(w, status, err) }
func writeErrWithFields(w http.ResponseWriter, status int, err error, extra map[string]any) {
	httpx.WriteErrWithFields(w, status, err, extra)
}
func writeErrOrNotFound(w http.ResponseWriter, fallbackStatus int, err error) {
	httpx.WriteErrOrNotFound(w, fallbackStatus, err)
}
func writeErrOrNotFoundMsg(w http.ResponseWriter, fallbackStatus int, err error, notFoundMsg string) {
	httpx.WriteErrOrNotFoundMsg(w, fallbackStatus, err, notFoundMsg)
}
func shouldRedact5xxMessage(msg string) bool         { return httpx.ShouldRedact5xxMessage(msg) }
func shouldRedact5xxError(err error) bool            { return httpx.ShouldRedact5xxError(err) }
func writeStoreErr(w http.ResponseWriter, err error) { httpx.WriteStoreErr(w, err) }
