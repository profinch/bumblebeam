package main

import (
	"encoding/hex"
	"fmt"
	"math"
	"math/big"
	"strings"
	"testing"
)

func hx(s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		panic(err)
	}
	return b
}

func TestAppendixB(t *testing.T) {
	origin := make([]byte, 32)
	for i := range origin {
		origin[i] = byte(i)
	}
	pf := prefixHash(origin, 26)
	if hex.EncodeToString(pf[:]) != "baaf5c3f870da9dc792e0b9682993b5ac874f0ddfab4a9e7330e5b5be5fc7f80" {
		t.Fatalf("prefix hash %x", pf)
	}
	chunks := []struct {
		n    uint32
		x, l string
	}{
		{11, "baaca7881eb93ac5d974653f7fd659fc1363d3a3", "ed19cb3b371011cc40747ecbbe1edc03f12f3fa802033c992cbd56d238118180"},
		{22, "0002ee43579541027eb4eff07a50e1dd2caf4024", "b0f0f97babe5ba27f8211e3055efbe5e9e57bfaca1efd3f85999d88bd47d9143"},
		{18, "0009e83e739954bf027e1acf56a05a462df00d3d", "10831fa719d3a11d49a428c8f513db8442ec93f7cd16bbb4f62fb19b3e1495ee"},
		{20, "000a6091ec7910514335f20ce8eb69cb539b624d", "6b1db6fd6fe96b73049461e30ba74ededbc8bfa4327f6282d94a489c4e69ac87"},
	}
	lv := map[uint64]H32{}
	for j, c := range chunks {
		l := leafHash(origin, 26, uint64(j), c.n, hx(c.x))
		if hex.EncodeToString(l[:]) != c.l {
			t.Fatalf("leaf %d %x", j, l)
		}
		lv[uint64(j)] = l
	}
	// part root: tree of height 9, chunks 0..3
	for h := 0; h < 9; h++ {
		nx := map[uint64]H32{}
		for p := range lv {
			nx[p>>1] = hashNode(lv[p&^1], lv[p|1])
		}
		lv = nx
	}
	pr := lv[0]
	if hex.EncodeToString(pr[:]) != "e298ea5adf745dfacb9a8922b779801ed960b4be2ea0ea3bb6632677efbbe303" {
		t.Fatalf("part root %x", pr)
	}
	rr := rootHash([]H32{pr})
	if hex.EncodeToString(rr[:]) != "3343bf17601315f5f0fa2bbeb3eb694402e104088bc90b4c811cffeb76a57985" {
		t.Fatalf("record root %x", rr)
	}
	seed := sha([]byte("BPRX test seed"))
	var got []string
	for tt := 0; tt < 8; tt++ {
		x := sha([]byte("BPRX/pick"), seed[:], u32(uint32(tt)))
		s := new(big.Int).SetBytes(x[:])
		got = append(got, s.Mod(s, big.NewInt(4)).String())
	}
	if strings.Join(got, " ") != "0 2 0 1 2 0 2 3" {
		t.Fatalf("draws %v", got)
	}
	key := sha([]byte("BPRX test permutation"))
	if hex.EncodeToString(key[:]) != "b5410d9978ce2f4d9790e2cb26fefeac087d26107a3f5d092db65c07739a82cd" {
		t.Fatalf("perm key")
	}
	p := newPerm(key[:], 32)
	var ps []string
	for i := uint64(0); i < 32; i++ {
		v := p.Fwd(i)
		if p.Inv(v) != i {
			t.Fatalf("inverse")
		}
		ps = append(ps, fmt.Sprint(v))
	}
	if strings.Join(ps, " ") != "13 27 3 21 30 25 16 4 20 1 10 29 22 18 15 31 14 12 17 5 24 9 19 7 23 2 26 8 6 0 11 28" {
		t.Fatalf("perm %v", ps)
	}
}

func TestPhiTable(t *testing.T) {
	cases := []struct {
		q, m int
		pct  float64
	}{{3200, 0, 2.90}, {3200, 100, 9.14}, {4000, 5, 2.79}, {9380, 0, 1.00}, {20000, 50, 1.07}, {9380, 100, 3.18}}
	for _, c := range cases {
		if v := math.Round(phi(c.q, c.m)*10000) / 100; v != c.pct {
			t.Errorf("phi(%d,%d) = %v, table %v", c.q, c.m, v, c.pct)
		}
	}
}

func TestSetCodec(t *testing.T) {
	// p2's body: Rice 2, cells of 2^21: cells 4 and 4+1+9
	parts, err := parseParts(hx("010001150282ff428001"))
	if err != nil {
		t.Fatal(err)
	}
	s := parts[0].Set
	if len(s) != 2 || toChunk(s[0].A) != 128 || toChunk(s[0].B) != 160 || toChunk(s[1].A) != 448 || toChunk(s[1].B) != 480 {
		t.Fatalf("decoded %v", s)
	}
}
