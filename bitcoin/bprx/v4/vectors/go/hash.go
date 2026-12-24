package main

import (
	"crypto/sha256"
	"encoding/binary"
)

type H32 = [32]byte

var zero32 H32

func sha(parts ...[]byte) H32 {
	h := sha256.New()
	for _, p := range parts {
		h.Write(p)
	}
	var out H32
	copy(out[:], h.Sum(nil))
	return out
}

func hashNode(l, r H32) H32 {
	if l == zero32 && r == zero32 {
		return zero32
	}
	return sha([]byte("BPRX/node"), l[:], r[:])
}

func u32(v uint32) []byte {
	var b [4]byte
	binary.BigEndian.PutUint32(b[:], v)
	return b[:]
}

func leafHash(origin []byte, N uint64, j uint64, n uint32, x []byte) H32 {
	return sha([]byte("BPRX/leaf"), origin, putVar(nil, N), putVar(nil, j), u32(n), x)
}

func prefixHash(origin []byte, N uint64) H32 {
	return sha([]byte("BPRX/cand"), origin, putVar(nil, N))
}

func recordID(body []byte) H32 {
	t := sha([]byte("BPRX/record"))
	return sha(t[:], t[:], body)
}

func rootHash(roots []H32) H32 {
	b := putVar([]byte("BPRX/root"), uint64(len(roots)))
	for _, r := range roots {
		b = append(b, r[:]...)
	}
	return sha(b)
}
