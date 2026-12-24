package main

import (
	"bytes"
	"errors"
	"math"
	"math/big"
	"math/bits"
	"sort"
)

type JudgeIn struct {
	Record []byte
	Seq    uint64
	Prev   []byte
	State  []Iv
	Held   []Iv
	Eps    float64
	Truth  Truth
}

type JudgeOut struct {
	Name    string   `json:"name"`
	Verdict string   `json:"verdict"`
	Q       *int     `json:"q,omitempty"`
	M       *int     `json:"m,omitempty"`
	Phi     *float64 `json:"phi,omitempty"`
	Lambda  *float64 `json:"lambda,omitempty"`
	Reason  string   `json:"-"`
}

type proofData struct {
	count uint64
	bits  []byte
	nodes []H32
}

type failIn struct {
	pick uint64
	h    uint64
	node H32
}

func broken(why string) *JudgeOut { return &JudgeOut{Verdict: "broken", Reason: why} }

func ignored(why string) *JudgeOut { return &JudgeOut{Verdict: "ignored", Reason: why} }

func judge(in JudgeIn) *JudgeOut {
	// step 1a: signature over the raw bytes (src sits at a fixed offset), then the chain: ignored
	raw := in.Record
	if len(raw) < 6+32+64 {
		return ignored("too short to carry a signature")
	}
	signedRaw := raw[:len(raw)-64]
	id := recordID(signedRaw)
	if !verifyStrict(raw[6:38], id[:], raw[len(raw)-64:]) {
		return ignored("signature")
	}
	rec, err := parseRecord(raw)
	if err != nil {
		return broken("parse: " + err.Error())
	}
	if rec.Seq != in.Seq || !bytes.Equal(rec.Prev, in.Prev) {
		return ignored("does not chain")
	}
	if rec.Seq == 1 && !bytes.Equal(rec.Src, rec.Origin) {
		return ignored("seq 1 not signed by origin")
	}
	for _, s := range rec.Sections {
		known := s.Tag == 1 || s.Tag == 2 || s.Tag == 3 || s.Tag == 4 || s.Tag == 5 || s.Tag == 6 || s.Tag == 8 || s.Tag == 10
		if s.Tag%2 == 0 && !known {
			return ignored("unknown even tag")
		}
	}
	// step 1b: the rest: broken
	if rec.NonMinimal {
		return broken("non-minimal varint")
	}
	if rec.Type != 2 {
		return broken("not a delta")
	}
	for _, s := range rec.Sections {
		switch s.Tag {
		case 1, 3, 4, 6:
			return broken("retired tag")
		case 5:
			return broken("next in a delta")
		}
	}
	if !rec.hasSection(2) {
		return broken("delta without parts")
	}
	sp := Space{N: rec.N, Bits: uint(rec.N - 1)}
	if sp.Bits < C || sp.Bits > 127 {
		return broken("space out of scope")
	}
	partsBody := rec.section(2)
	parts, err := parseParts(partsBody)
	if err != nil {
		return broken("parts: " + err.Error())
	}
	if err := resolveParts(parts, in.State, sp); err != nil {
		return broken(err.Error())
	}
	cps := committedParts(parts)
	hasCommit, hasOpen := rec.hasSection(8), rec.hasSection(10)
	if len(cps) > 0 && !hasCommit {
		return broken("committed part without commit")
	}
	if len(cps) == 0 && hasCommit {
		return broken("commit without committed part")
	}
	if hasCommit != hasOpen {
		return broken("commit and openings must come together")
	}
	if !hasCommit {
		return &JudgeOut{Verdict: "uncommitted", Reason: "no committed part"}
	}
	cbody := rec.section(8)
	cr := &reader{b: cbody}
	k, err := cr.var64()
	if err != nil {
		return broken("commit")
	}
	if k > uint64(len(cbody))/32 {
		return broken("commit")
	}
	roots := make([]H32, k)
	for i := range roots {
		b, err := cr.bytes(32)
		if err != nil {
			return broken("commit")
		}
		copy(roots[i][:], b)
	}
	q64, err := cr.var64()
	if err != nil || cr.off != len(cbody) {
		return broken("commit")
	}
	if q64 < 3200 || q64 > 32768 {
		return broken("q out of range")
	}
	q := int(q64)
	if k != uint64(len(cps)) { // step 1 (draft 4.5): before the picks
		return broken("k differs from committed parts")
	}

	// picks
	seed := seedOf(rec.Head, partsBody, cbody)
	picks, ok := drawPicks(seed, cps, q)
	if !ok {
		return &JudgeOut{Verdict: "uncommitted", Reason: "fewer than q kept slots"}
	}
	// openings grammar (structure)
	ob := rec.section(10)
	or := &reader{b: ob}
	f, err := or.var64()
	if err != nil || f > uint64(len(ob)) {
		return broken("openings")
	}
	fails := make([]failIn, f)
	for i := range fails {
		if fails[i].pick, err = or.var64(); err != nil {
			return broken("openings")
		}
		if fails[i].h, err = or.var64(); err != nil {
			return broken("openings")
		}
		b, err := or.bytes(32)
		if err != nil {
			return broken("openings")
		}
		copy(fails[i].node[:], b)
		if i > 0 && fails[i].pick <= fails[i-1].pick {
			return broken("fail entries not strictly ascending")
		}
		if fails[i].pick >= q64 {
			return broken("fail pick index >= q")
		}
	}
	proofs := make([]proofData, len(cps))
	for i := range proofs {
		c, err := or.var64()
		if err != nil || c > uint64(len(ob))*8 {
			return broken("openings proof")
		}
		bb, err := or.bytes(int((c + 7) / 8))
		if err != nil {
			return broken("openings proof")
		}
		set := 0
		for p := uint64(0); p < uint64(len(bb))*8; p++ {
			bit := (bb[p/8] >> (7 - p%8)) & 1
			if p >= c && bit != 0 {
				return broken("nonzero padding in presence bits")
			}
			if bit == 1 {
				set++
			}
		}
		nodes := make([]H32, set)
		for j := range nodes {
			b, err := or.bytes(32)
			if err != nil {
				return broken("openings proof")
			}
			copy(nodes[j][:], b)
			if nodes[j] == zero32 {
				return broken("present node is zero")
			}
		}
		proofs[i] = proofData{c, bb, nodes}
	}
	if or.off != len(ob) {
		return broken("bytes after the last proof")
	}

	// set picks landing on a key of an earlier pass part, an earlier record or this record:
	// resolveParts already refused any set meeting S(seq-1) or an earlier part exactly.

	// fail entries: nodes, grammar against the picks
	type fnode struct {
		part int
		h    int
		pos  uint64 // node position at height h
	}
	fnodes := make([]fnode, len(fails))
	for i, fe := range fails {
		pk := picks[fe.pick]
		if fe.h > uint64(cps[pk.Part].Ht) {
			return broken("fail entry above the part tree's height")
		}
		fnodes[i] = fnode{pk.Part, int(fe.h), pk.Pos >> fe.h}
	}
	for i := range fnodes {
		for j := range fnodes {
			if i == j || fnodes[i].part != fnodes[j].part {
				continue
			}
			a, b := fnodes[i], fnodes[j]
			if a.h <= b.h && a.pos>>uint(b.h-a.h) == b.pos {
				return broken("fail entries overlap")
			}
		}
	}
	under := make([]int, len(picks)) // fail index+1, 0 = none
	for k, pk := range picks {
		for i, fn := range fnodes {
			if fn.part == pk.Part && pk.Pos>>uint(fn.h) == fn.pos {
				under[k] = i + 1
				break
			}
		}
	}
	for i := range fails {
		for k := 0; k < len(picks); k++ {
			if under[k] == i+1 {
				if uint64(k) != fails[i].pick {
					return broken("fail pick index is not the lowest pick under its node")
				}
				break
			}
		}
	}

	// rebuild the roots
	origin := rec.Origin
	for i, p := range cps {
		leaves := map[uint64]H32{}
		for k, pk := range picks {
			if pk.Part != i {
				continue
			}
			if under[k] == 0 {
				leaves[pk.Pos] = in.Truth.leaf(origin, rec.N, pk.J)
			} else if fails[under[k]-1].h == 0 {
				if in.Truth.leaf(origin, rec.N, pk.J) == fails[under[k]-1].node {
					return broken("H = 0 fail entry gives the true leaf")
				}
			}
		}
		fm := map[int]map[uint64]H32{}
		for fi, fn := range fnodes {
			if fn.part == i {
				if fm[fn.h] == nil {
					fm[fn.h] = map[uint64]H32{}
				}
				fm[fn.h][fn.pos] = fails[fi].node
			}
		}
		pd := proofs[i]
		var bitPos uint64
		nodeIdx := 0
		got, err := walk(p.Ht, leaves, fm, func(h int, pos uint64) (H32, error) {
			if bitPos >= pd.count {
				return zero32, errors.New("proof too short")
			}
			bit := (pd.bits[bitPos/8] >> (7 - bitPos%8)) & 1
			bitPos++
			if bit == 0 {
				return zero32, nil
			}
			v := pd.nodes[nodeIdx]
			nodeIdx++
			return v, nil
		})
		if err != nil {
			return broken("walk: " + err.Error())
		}
		if bitPos != pd.count {
			return broken("proof count differs from the bits read")
		}
		if got != roots[i] {
			return broken("part root differs")
		}
	}

	m := 0
	for k := range picks {
		if under[k] != 0 {
			m++
		}
	}
	ph := phi(q, m)
	lam := lambdaExact(cps, in.Held)
	out := &JudgeOut{Q: &q, M: &m}
	php := round(ph, 6)
	lap := round(lam, 9)
	out.Phi, out.Lambda = &php, &lap
	if ph <= in.Eps*lam {
		out.Verdict = "proven"
	} else {
		out.Verdict = "short"
	}
	return out
}

func round(v float64, d int) float64 {
	p := math.Pow(10, float64(d))
	return math.Round(v*p) / p
}

// lambdaExact: share of the committed parts' kept chunks not wholly held.
func lambdaExact(cps []*Part, held []Iv) float64 {
	var hc []CIv
	for _, iv := range canon(held) {
		a := new(big.Int).Add(iv.A, new(big.Int).Sub(chunkSize, big.NewInt(1)))
		a.Rsh(a, C)
		b := new(big.Int).Rsh(iv.B, C)
		if a.Cmp(b) < 0 {
			hc = append(hc, CIv{a.Uint64(), b.Uint64()})
		}
	}
	sort.Slice(hc, func(i, j int) bool { return hc[i].A < hc[j].A })
	overlap := func(c CIv) uint64 {
		var s uint64
		for _, h := range hc {
			lo, hi := max(c.A, h.A), min(c.B, h.B)
			if lo < hi {
				s += hi - lo
			}
		}
		return s
	}
	var total, heldN uint64
	for _, p := range cps {
		if p.Kind == 0 {
			for _, c := range p.civs {
				total += c.B - c.A
				heldN += overlap(c)
			}
		} else {
			sh := uint(p.U - C)
			for _, u := range p.keptUnits {
				c := CIv{u << sh, (u + 1) << sh}
				total += c.B - c.A
				heldN += overlap(c)
			}
		}
	}
	_ = bits.Len
	return float64(total-heldN) / float64(total)
}
