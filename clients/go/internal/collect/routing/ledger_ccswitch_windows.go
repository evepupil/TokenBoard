//go:build windows

package routing

import "os"

// platformLedgerOwnership cannot answer the same-user question on Windows. There is no
// POSIX owner uid in what Go hands back (syscall carries
// Win32FileAttributeData, which has no security descriptor), and Go synthesizes the
// mode bits from the read-only attribute, so an owner-or-mode assertion here would be a
// guess in both directions: it would refuse ledgers that are perfectly private, and a
// pass would claim a check that never ran.
//
// So the guard reports the question as unanswerable and the read decides. Opening the
// database is where a genuine denial surfaces on this platform, and it arrives as an
// unreadable presence through the same path any other failure takes. The caller must not
// read this as the ledger having passed a check it did not get.
func platformLedgerOwnership(path string) (ledgerOwnership, error) {
	if _, err := os.Stat(path); err != nil {
		return ledgerOwnership{}, err
	}
	return ledgerOwnership{Expressible: false}, nil
}
