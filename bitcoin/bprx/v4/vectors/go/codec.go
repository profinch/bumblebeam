package main

import (
	"errors"
	"math/big"
	"sort"
)

var errShort = errors.New("truncated")

// ---- LEB128 ----

func putVar(b []byte, v uint64) []byte {
	for v >= 0x80 {
		b = append(b, byte(v)|0x80)
		v >>= 7
	}
	return append(b, byte(v))
}

func putVarBig(b []byte, v *big.Int) []byte {
	x := new(big.Int).Set(v)
	m := big.NewInt(0x7f)
	for {
		low := new(big.Int).And(x, m).Uint64()
		x.Rsh(x, 7)
		if x.Sign() == 0 {
			return append(b, byte(low))
		}
		b = append(b, byte(low)|0x80)
	}
}

type reader struct {
	b          []byte
	off        int
	nonMinimal bool // set when a non-minimal LEB128 was read (lenient reading)
	lenient    bool
}

func (r *reader) u8() (byte, error) {
	if r.off >= len(r.b) {
		return 0, errShort
	}
	v := r.b[r.off]
	r.off++
	return v, nil
}

func (r *reader) bytes(n int) ([]byte, error) {
	if n < 0 || r.off+n > len(r.b) {
		return nil, errShort
	}
	v := r.b[r.off : r.off+n]
	r.off += n
	return v, nil
}

// varBig reads an unbounded LEB128 integer. Non-minimal forms (trailing 0x80 .. 0x00) are refused.
func (r *reader) varBig() (*big.Int, error) {
	v := new(big.Int)
	shift := uint(0)
	for {
		c, err := r.u8()
		if err != nil {
			return nil, err
		}
		t := new(big.Int).SetUint64(uint64(c & 0x7f))
		v.Or(v, t.Lsh(t, shift))
		shift += 7
		if c&0x80 == 0 {
			if c == 0 && shift > 7 {
				r.nonMinimal = true
				if !r.lenient {
					return nil, errors.New("non-minimal varint")
				}
			}
			return v, nil
		}
	}
}

func (r *reader) var64() (uint64, error) {
	v, err := r.varBig()
	if err != nil {
		return 0, err
	}
	if !v.IsUint64() {
		return 0, errors.New("varint too large")
	}
	return v.Uint64(), nil
}

// ---- bits ----

type bitReader struct {
	b   []byte
	pos int // bit position
}

func (br *bitReader) bit() (uint, error) {
	if br.pos >= len(br.b)*8 {
		return 0, errShort
	}
	v := (br.b[br.pos/8] >> (7 - uint(br.pos%8))) & 1
	br.pos++
	return uint(v), nil
}

func (br *bitReader) bitsBig(n int) (*big.Int, error) {
	v := new(big.Int)
	for i := 0; i < n; i++ {
		b, err := br.bit()
		if err != nil {
			return nil, err
		}
		v.Lsh(v, 1)
		if b == 1 {
			v.SetBit(v, 0, 1)
		}
	}
	return v, nil
}

func (br *bitReader) code(c byte) (*big.Int, error) {
	if c == 255 {
		return nil, errors.New("code 255")
	}
	if c <= 127 {
		// Exp-Golomb of order k: z zeros, then (z + k + 1) bits whose value is v + 2^k
		k := int(c)
		z := 0
		for {
			b, err := br.bit()
			if err != nil {
				return nil, err
			}
			if b == 1 {
				break
			}
			z++
			if z > 4096 {
				return nil, errors.New("eg too long")
			}
		}
		rest, err := br.bitsBig(z + k)
		if err != nil {
			return nil, err
		}
		v := new(big.Int).Lsh(big.NewInt(1), uint(z+k))
		v.Or(v, rest)
		return v.Sub(v, new(big.Int).Lsh(big.NewInt(1), uint(k))), nil
	}
	// Rice of order k: quotient as zeros then a one, then k bits
	k := int(c) - 128
	q := 0
	for {
		b, err := br.bit()
		if err != nil {
			return nil, err
		}
		if b == 1 {
			break
		}
		q++
		if q > 1<<24 {
			return nil, errors.New("rice too long")
		}
	}
	rest, err := br.bitsBig(k)
	if err != nil {
		return nil, err
	}
	v := new(big.Int).Lsh(big.NewInt(int64(q)), uint(k))
	return v.Or(v, rest), nil
}

// ---- sets ----

type Iv struct{ A, B *big.Int }

type Tier struct {
	U   int
	Ivs []Iv
}

// decodeSet reads a set; returns tiers (each tier's intervals) and the canonical union.
func decodeSet(r *reader) ([]Tier, []Iv, error) {
	nt, err := r.var64()
	if err != nil {
		return nil, nil, err
	}
	var tiers []Tier
	var all []Iv
	for t := uint64(0); t < nt; t++ {
		u, err := r.u8()
		if err != nil {
			return nil, nil, err
		}
		count, err := r.var64()
		if err != nil {
			return nil, nil, err
		}
		gapCode, err := r.u8()
		if err != nil {
			return nil, nil, err
		}
		lenCode, err := r.u8()
		if err != nil {
			return nil, nil, err
		}
		if gapCode == 255 {
			return nil, nil, errors.New("gapCode 255")
		}
		br := &bitReader{b: r.b[r.off:]}
		unit := new(big.Int).Lsh(big.NewInt(1), uint(u))
		var ivs []Iv
		var prevEnd *big.Int
		for i := uint64(0); i < count; i++ {
			g, err := br.code(gapCode)
			if err != nil {
				return nil, nil, err
			}
			var a, b *big.Int
			if lenCode == 255 {
				a = new(big.Int).Lsh(g, uint(u))
				if prevEnd != nil {
					a.Add(a, prevEnd)
				}
				b = new(big.Int).Add(a, unit)
			} else {
				if prevEnd == nil {
					a = new(big.Int).Lsh(g, uint(u))
				} else {
					a = new(big.Int).Add(g, big.NewInt(1))
					a.Lsh(a, uint(u))
					a.Add(a, prevEnd)
				}
				l, err := br.code(lenCode)
				if err != nil {
					return nil, nil, err
				}
				l.Add(l, big.NewInt(1))
				b = new(big.Int).Add(a, l.Lsh(l, uint(u)))
			}
			ivs = append(ivs, Iv{a, b})
			prevEnd = b
		}
		nbytes := (br.pos + 7) / 8
		// padding bits must be zero
		for p := br.pos; p < nbytes*8; p++ {
			if (br.b[p/8]>>(7-uint(p%8)))&1 != 0 {
				return nil, nil, errors.New("nonzero set padding")
			}
		}
		r.off += nbytes
		tiers = append(tiers, Tier{int(u), ivs})
		all = append(all, ivs...)
	}
	// tiers MUST NOT overlap (and intervals within a tier are disjoint by construction)
	sort.Slice(all, func(i, j int) bool { return all[i].A.Cmp(all[j].A) < 0 })
	for i := 1; i < len(all); i++ {
		if all[i].A.Cmp(all[i-1].B) < 0 {
			return nil, nil, errors.New("tiers overlap")
		}
	}
	return tiers, canon(all), nil
}

func canon(s []Iv) []Iv {
	s = append([]Iv(nil), s...)
	sort.Slice(s, func(i, j int) bool { return s[i].A.Cmp(s[j].A) < 0 })
	var out []Iv
	for _, iv := range s {
		if iv.A.Cmp(iv.B) >= 0 {
			continue
		}
		if len(out) > 0 && iv.A.Cmp(out[len(out)-1].B) <= 0 {
			if iv.B.Cmp(out[len(out)-1].B) > 0 {
				out[len(out)-1].B = iv.B
			}
			continue
		}
		out = append(out, Iv{new(big.Int).Set(iv.A), new(big.Int).Set(iv.B)})
	}
	return out
}

func meets(s []Iv, a, b *big.Int) bool {
	for _, iv := range s {
		if iv.A.Cmp(b) < 0 && a.Cmp(iv.B) < 0 {
			return true
		}
	}
	return false
}

func setsMeet(x, y []Iv) bool {
	for _, iv := range x {
		if meets(y, iv.A, iv.B) {
			return true
		}
	}
	return false
}

func contains(s []Iv, v *big.Int) bool {
	one := big.NewInt(1)
	return meets(s, v, new(big.Int).Add(v, one))
}
