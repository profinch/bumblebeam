package main

import (
	"errors"
	"fmt"
	"math/big"
	"math/bits"
	"sort"
)

const C = 16

type CIv struct{ A, B uint64 } // chunk interval [A, B)

type Part struct {
	Kind      byte
	Committed byte
	Set       []Iv // kind 0: canonical keys
	Tiers     []Tier
	U         int
	Key       []byte
	C0, C     uint64
	Except    []Iv

	perm      *Perm
	keptUnit  map[uint64]uint64 // pass index i -> unit, for kept units only
	keptUnits []uint64
	Keys      []Iv // the part's keys (canonical)

	// committed only
	Ht      int
	L       uint64
	civs    []CIv
	cprefix []uint64
}

type Space struct {
	N    uint64
	Bits uint
}

func (sp Space) size() *big.Int { return new(big.Int).Lsh(big.NewInt(1), sp.Bits) }

type ruleErr struct{ msg string }

func (e ruleErr) Error() string { return e.msg }

func brk(f string, a ...any) error { return ruleErr{fmt.Sprintf(f, a...)} }

func parseParts(body []byte) ([]*Part, error) {
	r := &reader{b: body}
	n, err := r.var64()
	if err != nil {
		return nil, err
	}
	var parts []*Part
	for i := uint64(0); i < n; i++ {
		p := &Part{}
		if p.Kind, err = r.u8(); err != nil {
			return nil, err
		}
		switch p.Kind {
		case 0:
			if p.Tiers, p.Set, err = decodeSet(r); err != nil {
				return nil, err
			}
		case 1:
			u, err := r.u8()
			if err != nil {
				return nil, err
			}
			p.U = int(u)
			if p.Key, err = r.bytes(32); err != nil {
				return nil, err
			}
			if p.C0, err = r.var64(); err != nil {
				return nil, err
			}
			if p.C, err = r.var64(); err != nil {
				return nil, err
			}
			if _, p.Except, err = decodeSet(r); err != nil {
				return nil, err
			}
		default:
			return nil, errors.New("unknown part kind")
		}
		if p.Committed, err = r.u8(); err != nil {
			return nil, err
		}
		parts = append(parts, p)
	}
	if r.off != len(body) {
		return nil, errors.New("trailing bytes in parts")
	}
	return parts, nil
}

var chunkSize = new(big.Int).Lsh(big.NewInt(1), C)

func aligned(v *big.Int) bool { return new(big.Int).Mod(v, chunkSize).Sign() == 0 }

func toChunk(v *big.Int) uint64 { return new(big.Int).Rsh(v, C).Uint64() }

// resolveParts applies section 3: computes each part's keys against S(seq-1) and earlier parts,
// checks the delta rules and the committed parts' alignment, and lays out the committed parts' slots.
func resolveParts(parts []*Part, S []Iv, sp Space) error {
	prior := canon(S)
	size := sp.size()
	for idx, p := range parts {
		if p.Committed > 1 {
			return brk("part %d: committed byte %d", idx, p.Committed)
		}
		switch p.Kind {
		case 0:
			for _, iv := range p.Set {
				if iv.B.Cmp(size) > 0 {
					return brk("part %d: set outside the space", idx)
				}
			}
			if setsMeet(p.Set, prior) {
				return brk("part %d: set meets S(seq-1) or an earlier part", idx)
			}
			if p.Committed == 1 {
				for _, t := range p.Tiers {
					if t.U < C {
						return brk("part %d: committed tier with u < C", idx)
					}
				}
				for _, iv := range p.Set {
					if !aligned(iv.A) || !aligned(iv.B) {
						return brk("part %d: not on chunk boundaries", idx)
					}
				}
			}
			p.Keys = p.Set
		case 1:
			if uint(p.U) > sp.Bits {
				return brk("part %d: u > bits", idx)
			}
			M := sp.Bits - uint(p.U)
			if M > 63 {
				return errors.New("pass space too large for this implementation")
			}
			Mn := uint64(1) << M
			if !(p.C0 < p.C && p.C <= Mn) {
				return brk("part %d: c0 < c <= 2^(bits-u) fails", idx)
			}
			if p.Committed == 1 && p.U < C {
				return brk("part %d: committed pass with u < C", idx)
			}
			p.perm = newPerm(p.Key, Mn)
			p.keptUnit = map[uint64]uint64{}
			var keys []Iv
			for i := p.C0; i < p.C; i++ {
				unit := p.perm.Fwd(i)
				ub := new(big.Int).SetUint64(unit)
				if contains(p.Except, ub) {
					continue
				}
				a := new(big.Int).Lsh(ub, uint(p.U))
				b := new(big.Int).Lsh(new(big.Int).Add(ub, big.NewInt(1)), uint(p.U))
				if meets(prior, a, b) {
					continue
				}
				p.keptUnit[i] = unit
				p.keptUnits = append(p.keptUnits, unit)
				keys = append(keys, Iv{a, b})
			}
			p.Keys = canon(keys)
		}
		prior = canon(append(prior, p.Keys...))
		if p.Committed == 1 {
			if p.Kind == 0 {
				p.Ht = int(sp.Bits) - C
				var acc uint64
				for _, iv := range p.Set {
					c := CIv{toChunk(iv.A), toChunk(iv.B)}
					p.civs = append(p.civs, c)
					p.cprefix = append(p.cprefix, acc)
					acc += c.B - c.A
				}
				p.L = acc
			} else {
				p.L = (p.C - p.C0) << uint(p.U-C)
				p.Ht = 0
				if p.L > 1 {
					p.Ht = bits.Len64(p.L - 1)
				}
			}
		}
	}
	return nil
}

func committedParts(parts []*Part) []*Part {
	var out []*Part
	for _, p := range parts {
		if p.Committed == 1 {
			out = append(out, p)
		}
	}
	return out
}

type Pick struct {
	Part int
	Slot uint64
	J    uint64
	Pos  uint64
}

// slotChunk maps a slot of a committed part to (chunk, position, kept).
func (p *Part) slotChunk(s uint64) (uint64, uint64, bool) {
	if p.Kind == 0 {
		k := sort.Search(len(p.cprefix), func(i int) bool { return p.cprefix[i] > s }) - 1
		j := p.civs[k].A + (s - p.cprefix[k])
		return j, j, true
	}
	sh := uint(p.U - C)
	i := p.C0 + s>>sh
	r := s & (1<<sh - 1)
	unit, ok := p.keptUnit[i]
	if !ok {
		return 0, s, false
	}
	return unit<<sh | r, s, true
}

// posOfChunk maps a chunk number to its tree position in a committed part.
func (p *Part) posOfChunk(j uint64) (uint64, bool) {
	if p.Kind == 0 {
		for _, c := range p.civs {
			if j >= c.A && j < c.B {
				return j, true
			}
		}
		return 0, false
	}
	sh := uint(p.U - C)
	unit := j >> sh
	i := p.perm.Inv(unit)
	if _, ok := p.keptUnit[i]; !ok || i < p.C0 || i >= p.C {
		return 0, false
	}
	return (i-p.C0)<<sh | (j & (1<<sh - 1)), true
}

func drawPicks(seed H32, cps []*Part, q int) ([]Pick, bool) {
	var L uint64
	for _, p := range cps {
		L += p.L
	}
	if L == 0 {
		return nil, false
	}
	Lb := new(big.Int).SetUint64(L)
	var picks []Pick
	for t := 0; t < 64*q && len(picks) < q; t++ {
		x := sha([]byte("BPRX/pick"), seed[:], u32(uint32(t)))
		s := new(big.Int).SetBytes(x[:])
		s.Mod(s, Lb)
		slot := s.Uint64()
		for pi, p := range cps {
			if slot < p.L {
				j, pos, ok := p.slotChunk(slot)
				if ok {
					picks = append(picks, Pick{pi, slot, j, pos})
				}
				break
			}
			slot -= p.L
		}
	}
	return picks, len(picks) == q
}

// walk rebuilds a part root from known leaves, fail nodes and a supplier of the needed nodes.
// fails maps height -> position -> node. need is called in walk order.
func walk(ht int, leaves map[uint64]H32, fails map[int]map[uint64]H32, need func(h int, pos uint64) (H32, error)) (H32, error) {
	cur := map[uint64]H32{}
	for k, v := range leaves {
		cur[k] = v
	}
	insert := func(h int) error {
		for pos, v := range fails[h] {
			if _, dup := cur[pos]; dup {
				return brk("fail node overlaps computed node")
			}
			cur[pos] = v
		}
		return nil
	}
	for h := 0; h < ht; h++ {
		if err := insert(h); err != nil {
			return zero32, err
		}
		keys := make([]uint64, 0, len(cur))
		for k := range cur {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(a, b int) bool { return keys[a] < keys[b] })
		next := map[uint64]H32{}
		for _, p := range keys {
			parent := p >> 1
			if _, done := next[parent]; done {
				continue
			}
			l, r := p&^1, p|1
			lv, lok := cur[l]
			rv, rok := cur[r]
			var err error
			if !lok {
				if lv, err = need(h, l); err != nil {
					return zero32, err
				}
			}
			if !rok {
				if rv, err = need(h, r); err != nil {
					return zero32, err
				}
			}
			next[parent] = hashNode(lv, rv)
		}
		cur = next
	}
	if err := insert(ht); err != nil {
		return zero32, err
	}
	if v, ok := cur[0]; ok {
		if len(cur) != 1 {
			return zero32, brk("position past the tree")
		}
		return v, nil
	}
	if len(cur) != 0 {
		return zero32, brk("position past the tree")
	}
	return need(ht, 0)
}
