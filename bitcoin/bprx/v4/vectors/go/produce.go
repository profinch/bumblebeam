package main

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strconv"
	"strings"
)

type Truth map[uint64]struct {
	N uint32
	X []byte
}

type StoreNode struct {
	J0   uint64
	H    int
	Node H32
}

type block struct {
	part int
	h    int
	pos  uint64 // node position at height h
	node H32
	ok   bool
}

type ProduceIn struct {
	Seed      []byte
	N         uint64
	Seq       uint64
	Prev      []byte
	Time      uint64
	State     []Iv
	PartsBody []byte
	Q         int
	Store     []StoreNode
	Truth     Truth
}

type FailOut struct {
	Pick int    `json:"pick"`
	H    int    `json:"H"`
	Node string `json:"node"`
}

type PickOut struct {
	Part int    `json:"part"`
	Slot string `json:"slot"`
	J    string `json:"j"`
}

type ProduceOut struct {
	Name           string    `json:"name"`
	Origin         string    `json:"origin"`
	Prefix         string    `json:"prefix"`
	PartRoots      []string  `json:"part_roots"`
	RecordRoot     string    `json:"record_root"`
	Seed           string    `json:"seed"`
	PicksFirst     []PickOut `json:"picks_first"`
	PicksSHA256    string    `json:"picks_sha256"`
	Fails          []FailOut `json:"fails"`
	OpeningsBytes  int       `json:"openings_bytes"`
	OpeningsSHA256 string    `json:"openings_sha256"`
	Record         string    `json:"record"`
	ID             string    `json:"id"`
}

func (t Truth) leaf(origin []byte, N, j uint64) H32 {
	e, ok := t[j]
	if !ok {
		panic(fmt.Sprintf("no truth for chunk %d", j))
	}
	return leafHash(origin, N, j, e.N, e.X)
}

type bitWriter struct {
	b []byte
	n int
}

func (w *bitWriter) put(bit int) {
	if w.n%8 == 0 {
		w.b = append(w.b, 0)
	}
	if bit == 1 {
		w.b[len(w.b)-1] |= 1 << (7 - uint(w.n%8))
	}
	w.n++
}

func produce(in ProduceIn) (*ProduceOut, error) {
	priv := ed25519.NewKeyFromSeed(in.Seed)
	src := []byte(priv.Public().(ed25519.PublicKey))
	origin := src
	sp := Space{N: in.N, Bits: uint(in.N - 1)}
	parts, err := parseParts(in.PartsBody)
	if err != nil {
		return nil, err
	}
	if err := resolveParts(parts, in.State, sp); err != nil {
		return nil, err
	}
	cps := committedParts(parts)

	// committed trees from the stored nodes
	levels := make([][]map[uint64]H32, len(cps))
	for i, p := range cps {
		levels[i] = make([]map[uint64]H32, p.Ht+1)
		for h := range levels[i] {
			levels[i][h] = map[uint64]H32{}
		}
	}
	blocks := map[[3]uint64]*block{}
	heights := make([]map[int]bool, len(cps))
	for i := range heights {
		heights[i] = map[int]bool{}
	}
	for _, s := range in.Store {
		pi, pos := -1, uint64(0)
		for i, p := range cps {
			if ps, ok := p.posOfChunk(s.J0); ok {
				pi, pos = i, ps
				break
			}
		}
		if pi < 0 {
			return nil, fmt.Errorf("stored node at chunk %d is in no committed part", s.J0)
		}
		if pos&(1<<uint(s.H)-1) != 0 {
			return nil, fmt.Errorf("stored node at chunk %d not aligned", s.J0)
		}
		// rebuild from the true leaves
		sub := map[uint64]H32{}
		for k := uint64(0); k < 1<<uint(s.H); k++ {
			sub[pos+k] = in.Truth.leaf(origin, in.N, s.J0+k)
		}
		subs := []map[uint64]H32{sub}
		for h := 0; h < s.H; h++ {
			nx := map[uint64]H32{}
			for p0 := range subs[h] {
				if p0&1 == 0 {
					nx[p0>>1] = hashNode(subs[h][p0], subs[h][p0|1])
				}
			}
			subs = append(subs, nx)
		}
		bpos := pos >> uint(s.H)
		ok := subs[s.H][bpos] == s.Node
		if ok {
			for h := 0; h <= s.H; h++ {
				for k, v := range subs[h] {
					levels[pi][h][k] = v
				}
			}
		} else {
			levels[pi][s.H][bpos] = s.Node
		}
		blocks[[3]uint64{uint64(pi), uint64(s.H), bpos}] = &block{pi, s.H, bpos, s.Node, ok}
		heights[pi][s.H] = true
	}
	roots := make([]H32, len(cps))
	for i, p := range cps {
		for h := 0; h < p.Ht; h++ {
			for pos := range levels[i][h] {
				par := pos >> 1
				if _, ok := levels[i][h+1][par]; ok {
					continue
				}
				levels[i][h+1][par] = hashNode(levels[i][h][par<<1], levels[i][h][par<<1|1])
			}
		}
		roots[i] = levels[i][p.Ht][0]
	}
	cb := commitBody(roots, in.Q)
	root := rootHash(roots)
	head := header(2, src, origin, in.N, in.Seq, in.Prev, in.Time)
	seed := seedOf(head, in.PartsBody, cb)
	picks, ok := drawPicks(seed, cps, in.Q)
	if !ok {
		return nil, fmt.Errorf("uncommitted: fewer than q picks")
	}

	// proof job
	type failE struct {
		pick int
		h    int
		node H32
		part int
		pos  uint64
	}
	var fails []failE
	failed := map[*block]bool{}
	underFail := make([]bool, len(picks))
	for k, pk := range picks {
		var blk *block
		for h := range heights[pk.Part] {
			if b, ok := blocks[[3]uint64{uint64(pk.Part), uint64(h), pk.Pos >> uint(h)}]; ok {
				blk = b
				break
			}
		}
		if blk == nil {
			return nil, fmt.Errorf("pick %d (chunk %d) under no stored node", k, pk.J)
		}
		if !blk.ok {
			underFail[k] = true
			if !failed[blk] {
				failed[blk] = true
				fails = append(fails, failE{k, blk.h, blk.node, blk.part, blk.pos})
			}
		}
	}
	op := putVar(nil, uint64(len(fails)))
	for _, f := range fails {
		op = putVar(op, uint64(f.pick))
		op = putVar(op, uint64(f.h))
		op = append(op, f.node[:]...)
	}
	for i, p := range cps {
		leaves := map[uint64]H32{}
		for k, pk := range picks {
			if pk.Part == i && !underFail[k] {
				leaves[pk.Pos] = levels[i][0][pk.Pos]
			}
		}
		fm := map[int]map[uint64]H32{}
		for _, f := range fails {
			if f.part == i {
				if fm[f.h] == nil {
					fm[f.h] = map[uint64]H32{}
				}
				fm[f.h][f.pos] = f.node
			}
		}
		bw := &bitWriter{}
		var nodes []byte
		got, err := walk(p.Ht, leaves, fm, func(h int, pos uint64) (H32, error) {
			v := levels[i][h][pos]
			if v == zero32 {
				bw.put(0)
			} else {
				bw.put(1)
				nodes = append(nodes, v[:]...)
			}
			return v, nil
		})
		if err != nil {
			return nil, err
		}
		if got != roots[i] {
			return nil, fmt.Errorf("producer walk does not rebuild part %d", i)
		}
		op = putVar(op, uint64(bw.n))
		op = append(op, bw.b...)
		op = append(op, nodes...)
	}
	secs := []Section{{2, in.PartsBody}, {8, cb}, {10, op}}
	signed := append(append([]byte{}, head...), sectionsBytes(secs)...)
	id := recordID(signed)
	sig := ed25519.Sign(priv, id[:])
	raw := append(signed, sig...)

	pf := prefixHash(origin, in.N)
	out := &ProduceOut{
		Origin:     hex.EncodeToString(origin),
		Prefix:     hex.EncodeToString(pf[:2])[:3],
		RecordRoot: hex.EncodeToString(root[:]),
		Seed:       hex.EncodeToString(seed[:]),
		Record:     hex.EncodeToString(raw),
		ID:         hex.EncodeToString(id[:]),
		Fails:      []FailOut{},
	}
	for _, r := range roots {
		out.PartRoots = append(out.PartRoots, hex.EncodeToString(r[:]))
	}
	var ss []string
	for k, pk := range picks {
		if k < 16 {
			out.PicksFirst = append(out.PicksFirst, PickOut{pk.Part, strconv.FormatUint(pk.Slot, 10), strconv.FormatUint(pk.J, 10)})
		}
		ss = append(ss, fmt.Sprintf("%d:%d", pk.Part, pk.Slot))
	}
	ph := sha256.Sum256([]byte(strings.Join(ss, ",")))
	out.PicksSHA256 = hex.EncodeToString(ph[:])
	for _, f := range fails {
		out.Fails = append(out.Fails, FailOut{f.pick, f.h, hex.EncodeToString(f.node[:])})
	}
	oh := sha256.Sum256(op)
	out.OpeningsBytes = len(op)
	out.OpeningsSHA256 = hex.EncodeToString(oh[:])
	return out, nil
}
