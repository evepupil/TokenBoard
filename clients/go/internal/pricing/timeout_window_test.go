package pricing

// Round-4 N5(d): the timeout-chain classification (refreshFailureWindow) gets
// a direct unit guard, not only the end-to-end fixtures — the whole short-
// window behavior rests on this predicate, and without a direct case a future
// refactor that loses the %w chain (e.g. rebuilding an error text) silently
// flips every timeout back onto the ten-minute window.

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"testing"
	"time"
)

func TestRefreshFailureWindowClassifiesByCause(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
		want time.Duration
	}{
		{"bare deadline", context.DeadlineExceeded, TimeoutBackoff},
		{"wrapped deadline", fmt.Errorf("Get %q: %w", "https://x/api", context.DeadlineExceeded), TimeoutBackoff},
		{"url.Error chain (real client shape)", &url.Error{Op: "Get", URL: "https://x/api", Err: context.DeadlineExceeded}, TimeoutBackoff},
		{"endpoint status failure", errors.New("Model pricing source returned HTTP 503"), RefreshFailureBackoff},
		{"cursor loop is not a timeout", errors.New("Model pricing response returned a cursor loop"), RefreshFailureBackoff},
		{"cancellation is not a deadline", context.Canceled, RefreshFailureBackoff},
	} {
		if got := refreshFailureWindow(tc.err); got != tc.want {
			t.Errorf("%s: window = %s, want %s", tc.name, got, tc.want)
		}
	}
}
