//go:build darwin

package core

import "testing"

func TestDarwinNetIOBytes(t *testing.T) {
	rx, tx, ok := readNetIOBytes()
	if !ok {
		t.Fatal("expected readNetIOBytes to succeed on darwin")
	}
	if rx == 0 && tx == 0 {
		t.Log("net io totals are 0 on idle interfaces")
	}
}
