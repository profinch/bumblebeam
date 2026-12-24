package main

import (
	"bytes"
	"crypto/ed25519"
	"errors"
	"math/big"
)

type Section struct {
	Tag  uint64
	Body []byte
}

type Record struct {
	Type       byte
	Src        []byte
	Origin     []byte
	N          uint64
	Seq        uint64
	Prev       []byte
	Time       uint64
	Head       []byte // magic through time
	Sections   []Section
	Signed     []byte // every byte before sig
	Sig        []byte
	NonMinimal bool
}

func header(typ byte, src, origin []byte, N, seq uint64, prev []byte, time uint64) []byte {
	b := []byte("BPRX1")
	b = append(b, typ)
	b = append(b, src...)
	b = append(b, origin...)
	b = putVar(b, N)
	b = putVar(b, seq)
	b = append(b, prev...)
	b = putVar(b, time)
	return b
}

func sectionsBytes(secs []Section) []byte {
	b := putVar(nil, uint64(len(secs)))
	for _, s := range secs {
		b = putVar(b, s.Tag)
		b = putVar(b, uint64(len(s.Body)))
		b = append(b, s.Body...)
	}
	return b
}

func parseRecord(raw []byte) (*Record, error) {
	if len(raw) < 64 {
		return nil, errShort
	}
	r := &reader{b: raw[:len(raw)-64], lenient: true}
	rec := &Record{}
	magic, err := r.bytes(5)
	if err != nil || string(magic) != "BPRX1" {
		return nil, errors.New("bad magic")
	}
	if rec.Type, err = r.u8(); err != nil {
		return nil, err
	}
	if rec.Src, err = r.bytes(32); err != nil {
		return nil, err
	}
	if rec.Origin, err = r.bytes(32); err != nil {
		return nil, err
	}
	if rec.N, err = r.var64(); err != nil {
		return nil, err
	}
	if rec.N == 0 {
		return nil, errors.New("other spaces not supported here")
	}
	if rec.Seq, err = r.var64(); err != nil {
		return nil, err
	}
	if rec.Prev, err = r.bytes(32); err != nil {
		return nil, err
	}
	if rec.Time, err = r.var64(); err != nil {
		return nil, err
	}
	rec.Head = raw[:r.off]
	ns, err := r.var64()
	if err != nil {
		return nil, err
	}
	var last uint64
	for i := uint64(0); i < ns; i++ {
		tag, err := r.var64()
		if err != nil {
			return nil, err
		}
		if i > 0 && tag <= last {
			return nil, errors.New("tags not strictly ascending")
		}
		last = tag
		l, err := r.var64()
		if err != nil {
			return nil, err
		}
		if l > uint64(len(raw)) {
			return nil, errShort
		}
		body, err := r.bytes(int(l))
		if err != nil {
			return nil, err
		}
		rec.Sections = append(rec.Sections, Section{tag, body})
	}
	if r.off != len(r.b) {
		return nil, errors.New("bytes between sections and sig")
	}
	rec.Signed = raw[:len(raw)-64]
	rec.Sig = raw[len(raw)-64:]
	rec.NonMinimal = r.nonMinimal
	return rec, nil
}

var fieldP = new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), 255), big.NewInt(19))

// canonicalPoint: the encoded y (little-endian, top bit cleared) must be below p.
func canonicalPoint(b []byte) bool {
	le := make([]byte, 32)
	for i := 0; i < 32; i++ {
		le[31-i] = b[i]
	}
	le[0] &= 0x7f
	return new(big.Int).SetBytes(le).Cmp(fieldP) < 0
}

func verifyStrict(pub, msg, sig []byte) bool {
	if !canonicalPoint(pub) || !canonicalPoint(sig[:32]) {
		return false
	}
	// crypto/ed25519 refuses S >= L
	return ed25519.Verify(ed25519.PublicKey(pub), msg, sig)
}

func (rec *Record) section(tag uint64) []byte {
	for _, s := range rec.Sections {
		if s.Tag == tag {
			return s.Body
		}
	}
	return nil
}

func (rec *Record) hasSection(tag uint64) bool {
	for _, s := range rec.Sections {
		if s.Tag == tag {
			return true
		}
	}
	return false
}

func seedOf(head, partsBody, commitBody []byte) H32 {
	b := append([]byte("BPRX/seed"), head...)
	b = putVar(b, uint64(len(partsBody)))
	b = append(b, partsBody...)
	b = append(b, commitBody...)
	return sha(b)
}

func commitBody(roots []H32, q int) []byte {
	b := putVar(nil, uint64(len(roots)))
	for _, r := range roots {
		b = append(b, r[:]...)
	}
	return putVar(b, uint64(q))
}

var _ = bytes.Equal
