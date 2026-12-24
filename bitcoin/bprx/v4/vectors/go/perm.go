package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"math/bits"
	"strconv"
)

type Perm struct {
	key      []byte
	M        uint64
	w, h, lo uint
}

func newPerm(key []byte, M uint64) *Perm {
	w := uint(bits.Len64(M - 1))
	if w < 2 {
		w = 2
	}
	h := (w + 1) / 2
	return &Perm{key: key, M: M, w: w, h: h, lo: w - h}
}

func (p *Perm) f(r int, x uint64, n uint) uint64 {
	m := hmac.New(sha256.New, p.key)
	m.Write([]byte(strconv.Itoa(r) + ":" + strconv.FormatUint(x, 16)))
	v := binary.BigEndian.Uint64(m.Sum(nil)[:8])
	if n >= 64 {
		return v
	}
	return v & (1<<n - 1)
}

func (p *Perm) enc(x uint64) uint64 {
	L, R := x>>p.lo, x&(1<<p.lo-1)
	for r := 0; r < 4; r++ {
		if r%2 == 0 {
			L ^= p.f(r, R, p.h)
		} else {
			R ^= p.f(r, L, p.lo)
		}
	}
	return L<<p.lo | R
}

func (p *Perm) dec(y uint64) uint64 {
	L, R := y>>p.lo, y&(1<<p.lo-1)
	for r := 3; r >= 0; r-- {
		if r%2 == 0 {
			L ^= p.f(r, R, p.h)
		} else {
			R ^= p.f(r, L, p.lo)
		}
	}
	return L<<p.lo | R
}

func (p *Perm) Fwd(i uint64) uint64 {
	v := p.enc(i)
	for v >= p.M {
		v = p.enc(v)
	}
	return v
}

func (p *Perm) Inv(v uint64) uint64 {
	x := p.dec(v)
	for x >= p.M {
		x = p.dec(x)
	}
	return x
}
