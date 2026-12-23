//go:build !windows

package routing

import (
	"os"
	"syscall"
)

// platformLedgerOwnership answers the same-user guard from the POSIX stat the ledger
// file carries. Both halves are required: the uid assertion catches a database written
// by another account (and the design's reason for existing at all is that a collector
// running as root would read it happily), and the mode assertion catches a home
// directory whose permissions were loosened by hand or by a sync tool, where the file
// still belongs to this user but anyone can read it.
//
// A FileInfo without a stat underneath is reported as "not this user's private file"
// rather than waved through: the guard is an assertion, and an assertion this code
// cannot evaluate is one that has not been satisfied.
func platformLedgerOwnership(path string) (ledgerOwnership, error) {
	info, err := os.Stat(path)
	if err != nil {
		return ledgerOwnership{}, err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return ledgerOwnership{Expressible: true, OwnedBySelf: false}, nil
	}
	return ledgerOwnership{
		Expressible: true,
		OwnedBySelf: int(stat.Uid) == os.Geteuid(),
		PrivateMode: info.Mode().Perm()&0o077 == 0,
	}, nil
}
